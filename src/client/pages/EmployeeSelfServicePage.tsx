import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  CalendarCheck,
  DollarSign,
  FileText,
  CreditCard,
  Receipt,
  Plus,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Clock,
  XCircle,
  X,
  Layers,
  ShieldAlert,
  Printer,
  BookOpen,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import { EmptyState } from '../components/common/EmptyState.tsx';
import { ExpenseModuleView } from '../components/expenses/ExpenseModuleView.tsx';
import { EmployeeAccountStatementView } from '../components/EmployeeAccountStatementView.tsx';
import {
  AuthUser,
  LeaveRequestItem,
  LeaveTypeItem,
  MonthlyLeaveSummary,
  PayslipItem,
  CompanyProfile,
} from '../../shared/types.ts';
import { formatMoney, getCurrencySymbol } from '../../shared/currency.ts';
import {
  formatDateInTimezone,
  formatUtcTimestamp,
  resolveCompanyDefaultYearMonth,
  syncCompanyTimezoneYearMonth,
} from '../../shared/timezone.ts';

interface EmployeeSelfServicePageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
}

export interface DemoSalaryAdvance {
  id: string;
  employeeCode: string;
  employeeName: string;
  amount: number;
  reason: string;
  requestedDate: string;
  disbursedDate: string | null;
  repaymentMonths: number;
  monthlyDeduction: number;
  status: 'PENDING_APPROVAL' | 'DISBURSED' | 'REPAID' | 'REJECTED';
  remarks: string | null;
  isSimulated: boolean;
}

function formatEssMinutes(totalMinutes: number | null | undefined): string {
  if (totalMinutes === null || totalMinutes === undefined || !Number.isFinite(totalMinutes)) {
    return '--';
  }
  const safe = Math.max(0, Math.round(totalMinutes));
  const hrs = Math.floor(safe / 60);
  const mins = safe % 60;
  return `${hrs}h ${String(mins).padStart(2, '0')}m`;
}

export function computeEssPayslipDeductionSummary(
  ps: Pick<PayslipItem, 'deductions' | 'lossOfPayDeduction'>
): {
  lopDeduction: number;
  otherDeductions: number;
  totalDeductions: number;
} {
  const totalDeductions = Math.max(0, Number(ps.deductions) || 0);
  const lopDeduction = Math.max(0, Number(ps.lossOfPayDeduction) || 0);
  const otherDeductions = Math.max(0, Number((totalDeductions - lopDeduction).toFixed(2)));
  return {
    lopDeduction,
    otherDeductions,
    totalDeductions,
  };
}

export interface EssMonthlyWorkingHoursSummaryCardProps {
  leaveSummary: MonthlyLeaveSummary;
  selectedYear: number;
  selectedMonth: number;
  baseCurrency?: string;
  roundingPrecision?: number;
}

export const EssMonthlyWorkingHoursSummaryCard: React.FC<EssMonthlyWorkingHoursSummaryCardProps> = ({
  leaveSummary,
  selectedYear,
  selectedMonth,
  baseCurrency,
  roundingPrecision,
}) => {
  const shortTimeHours = leaveSummary.shortTimeHours ?? leaveSummary.deductibleShortHours ?? 0;
  const extraTimeHours = leaveSummary.extraTimeHours ?? 0;
  const incompleteCount = leaveSummary.incompleteAttendanceCount ?? 0;
  const isProvisional =
    leaveSummary.reconciliationStatus !== undefined
      ? leaveSummary.reconciliationStatus === 'PROVISIONAL'
      : leaveSummary.isProvisional === true;
  const isFinalEligible =
    leaveSummary.reconciliationStatus === 'FINAL_ELIGIBLE' || leaveSummary.isMonthEnded === true;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <Clock className="w-4 h-4 text-emerald-400" />
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            Working Schedule &amp; Salary Deduction Breakdown ({selectedYear}-{String(selectedMonth).padStart(2, '0')})
          </h2>
          {isProvisional && (
            <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-amber-950/70 text-amber-300 border border-amber-700/70">
              PROVISIONAL
            </span>
          )}
          {!isProvisional && isFinalEligible && (
            <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-emerald-950/70 text-emerald-300 border border-emerald-700/70">
              FINAL_ELIGIBLE
            </span>
          )}
        </div>
        <div className="text-xs text-slate-400 font-mono">
          {leaveSummary.shiftSchedule ? (
            <span className="text-emerald-400 font-medium">{leaveSummary.shiftSchedule}</span>
          ) : leaveSummary.configuredDailyWorkingHours !== null ? (
            <span className="text-indigo-300 font-medium">
              Daily Target: {leaveSummary.configuredDailyWorkingHours} hrs/day (No Shift Assigned)
            </span>
          ) : (
            <span className="text-amber-400 font-medium">No Official Shift Assigned</span>
          )}
        </div>
      </div>

      {/* Provisional vs Final-Eligible Banner */}
      {isProvisional && (
        <div className="p-3 bg-amber-950/40 border border-amber-700/70 rounded-lg flex items-start gap-2.5 text-xs text-amber-200">
          <Clock className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <span>
            <strong>Provisional Estimate (PROVISIONAL):</strong>{' '}
            {leaveSummary.companyTimezone === null ? (
              <>
                Company timezone is not configured or invalid, so month-end eligibility cannot be confirmed yet. Deductions shown here remain provisional until a valid company timezone is configured.
              </>
            ) : (
              <>
                This calendar month is still in progress
                {leaveSummary.asOfDate && leaveSummary.companyTimezone
                  ? ` (as of ${leaveSummary.asOfDate} in ${leaveSummary.companyTimezone})`
                  : ''}
                . Deductions shown here are provisional month-to-date estimates; final reconciliation occurs after month-end
                {leaveSummary.eligibleForProcessingFrom
                  ? ` (from ${leaveSummary.eligibleForProcessingFrom})`
                  : ''}.
              </>
            )}
          </span>
        </div>
      )}
      {!isProvisional && isFinalEligible && (
        <div className="p-3 bg-emerald-950/30 border border-emerald-800/60 rounded-lg flex items-start gap-2.5 text-xs text-emerald-200">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          <span>
            <strong>Completed Month (FINAL_ELIGIBLE):</strong> This calendar month has ended and is eligible for final payroll processing. Official payslip amounts are finalized only after payroll approval and posting.
          </span>
        </div>
      )}

      {/* Incomplete Attendance Alert & Policy Warnings */}
      {(incompleteCount > 0 || (leaveSummary.warnings && leaveSummary.warnings.length > 0)) && (
        <div className="space-y-2">
          {incompleteCount > 0 && (
            <div className="p-3 bg-amber-950/50 border border-amber-700/80 rounded-lg flex items-start gap-2.5 text-xs text-amber-200">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                <strong>
                  {incompleteCount} incomplete attendance record{incompleteCount === 1 ? '' : 's'} detected:
                </strong>{' '}
                Missing check-out punch(es) require administrative review.
              </span>
            </div>
          )}
          {leaveSummary.warnings &&
            leaveSummary.warnings.map((w, idx) => (
              <div
                key={idx}
                className="p-3 bg-amber-950/40 border border-amber-800/80 rounded-lg flex items-start gap-2.5 text-xs text-amber-200"
              >
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <span>{w}</span>
              </div>
            ))}
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Configured Hours</span>
          <div className="text-sm font-bold text-slate-200 mt-1">
            {leaveSummary.configuredDailyWorkingHours !== null
              ? `${leaveSummary.configuredDailyWorkingHours} hrs/day`
              : 'Unavailable'}
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Monthly Allowance</span>
          <div className="text-sm font-bold text-indigo-300 mt-1">
            {leaveSummary.monthlyLeaveAllowance ?? 4.0} days
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Monthly Leave Used</span>
          <div className="text-sm font-bold text-slate-200 mt-1">
            {leaveSummary.monthApprovedDays ?? leaveSummary.approvedDays} days
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Remaining Leave</span>
          <div className="text-sm font-bold text-emerald-400 mt-1">
            {leaveSummary.monthRemainingLeave ?? 4} days
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Daily Salary Rate</span>
          <div className="text-sm font-bold text-slate-200 mt-1">
            {leaveSummary.dailySalaryRate
              ? formatMoney(leaveSummary.dailySalaryRate, baseCurrency, { decimals: roundingPrecision })
              : '--'}
            <span className="text-[10px] text-slate-500 font-normal ml-1">/ 30d</span>
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Hourly Salary Rate</span>
          <div className="text-sm font-bold text-slate-200 mt-1">
            {leaveSummary.hourlySalaryRate
              ? formatMoney(leaveSummary.hourlySalaryRate, baseCurrency, { decimals: roundingPrecision })
              : '--'}
            <span className="text-[10px] text-slate-500 font-normal ml-1">/ hr</span>
          </div>
        </div>
      </div>

      {/* Actual Worked vs Required, Short Time & Extra Time (Separated) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-slate-950 p-3 rounded-lg border border-slate-800/80">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Actual Worked vs Required</span>
          <div className="text-sm font-bold font-mono tabular-nums text-slate-200 mt-1">
            {formatEssMinutes(leaveSummary.totalActualWorkedMinutes)} /{' '}
            {formatEssMinutes(leaveSummary.totalRequiredMinutes)}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {leaveSummary.totalActualWorkedMinutes ?? 0} min worked · {leaveSummary.totalRequiredMinutes ?? 0} min required
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-rose-900/40">
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Short Time</span>
          <div
            className={`text-sm font-bold font-mono tabular-nums mt-1 ${
              shortTimeHours > 0 ? 'text-rose-400' : 'text-slate-300'
            }`}
          >
            {shortTimeHours} hrs
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {leaveSummary.shortTimeMinutes !== undefined ? `${leaveSummary.shortTimeMinutes} min` : 'Deductible shortfall'}
          </div>
        </div>

        <div className="bg-slate-950 p-3 rounded-lg border border-sky-900/50">
          <span className="text-[10px] text-sky-400 uppercase font-semibold">Extra Time (Informational Only)</span>
          <div className="text-sm font-bold font-mono tabular-nums text-sky-300 mt-1">
            {extraTimeHours} hrs
          </div>
          <div className="text-[10px] text-sky-300/80 mt-0.5">
            {leaveSummary.extraTimeMinutes !== undefined ? `${leaveSummary.extraTimeMinutes} min · ` : ''}
            Informational only — never offsets Short Time.
          </div>
        </div>

        <div
          className={`bg-slate-950 p-3 rounded-lg border ${
            incompleteCount > 0 ? 'border-amber-700/70' : 'border-slate-800/80'
          }`}
        >
          <span className="text-[10px] text-slate-500 uppercase font-semibold">Incomplete Attendance</span>
          <div
            className={`text-sm font-bold font-mono tabular-nums mt-1 ${
              incompleteCount > 0 ? 'text-amber-400' : 'text-emerald-400'
            }`}
          >
            {incompleteCount} record{incompleteCount === 1 ? '' : 's'}
          </div>
          <div className="text-[10px] text-slate-500 mt-0.5">
            {incompleteCount > 0 ? 'Pending punch completion' : 'No incomplete punches'}
          </div>
        </div>
      </div>

      {/* Deductions Breakdown Box */}
      <div className="bg-slate-950 p-4 rounded-lg border border-slate-800 space-y-3">
        <div className="text-xs font-semibold text-slate-300 flex items-center justify-between">
          <span>
            {isProvisional
              ? 'Provisional Payroll Deductions Estimate'
              : isFinalEligible
              ? 'Final-Eligible Payroll Deductions Computation'
              : 'Payroll Deductions Computation'}
          </span>
          <span className="text-[11px] text-slate-500">Extra Time is informational only and never offsets Short Time</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="p-3 bg-slate-900/60 rounded border border-slate-800/60 flex justify-between items-center">
            <div>
              <div className="text-[11px] text-slate-400">Excess Leave Deduction</div>
              <div className="text-[10px] text-slate-500">
                {leaveSummary.monthlyExcessLeaveDays ?? 0} excess day(s) × Daily Rate
              </div>
            </div>
            <div className="text-sm font-bold text-rose-400">
              {formatMoney(leaveSummary.excessLeaveDeduction || 0, baseCurrency, { decimals: roundingPrecision })}
            </div>
          </div>

          <div className="p-3 bg-slate-900/60 rounded border border-slate-800/60 flex justify-between items-center">
            <div>
              <div className="text-[11px] text-slate-400">Short-Hours Deduction</div>
              <div className="text-[10px] text-slate-500">
                {shortTimeHours} hrs × Hourly Rate
              </div>
            </div>
            <div className="text-sm font-bold text-rose-400">
              {formatMoney(leaveSummary.shortHoursDeduction || 0, baseCurrency, { decimals: roundingPrecision })}
            </div>
          </div>

          <div className="p-3 bg-slate-900/80 rounded border border-rose-900/40 flex justify-between items-center">
            <div>
              <div className="text-[11px] text-slate-300 font-medium">Total Deductions</div>
              <div className="text-[10px] text-slate-500">Excess Leave + Short Hours</div>
            </div>
            <div className="text-base font-extrabold text-rose-400">
              {formatMoney(leaveSummary.totalSalaryDeductions || 0, baseCurrency, { decimals: roundingPrecision })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export interface EssPayslipVoucherContentProps {
  payslip: PayslipItem;
  baseCurrency?: string;
  roundingPrecision?: number;
}

export const EssPayslipVoucherContent: React.FC<EssPayslipVoucherContentProps> = ({
  payslip,
  baseCurrency,
  roundingPrecision,
}) => {
  const { lopDeduction, otherDeductions, totalDeductions } = computeEssPayslipDeductionSummary(payslip);
  const breakdown = payslip.reconciliationBreakdown;
  const currency = breakdown?.currency || baseCurrency;

  return (
    <div className="space-y-5">
      {/* Employee Information Header */}
      <div className="bg-slate-950 border border-slate-800 p-4 rounded-xl grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
        <div>
          <span className="text-slate-500 block text-[10px]">EMPLOYEE NAME</span>
          <span className="font-semibold text-slate-200">{payslip.employeeName}</span>
        </div>
        <div>
          <span className="text-slate-500 block text-[10px]">EMPLOYEE CODE</span>
          <span className="font-mono text-slate-200">{payslip.employeeCode}</span>
        </div>
        <div>
          <span className="text-slate-500 block text-[10px]">PAYMENT DATE</span>
          <span className="text-slate-200">{payslip.paymentDate || 'Processed'}</span>
        </div>
        <div>
          <span className="text-slate-500 block text-[10px]">STATUS</span>
          <span className="text-emerald-400 font-semibold">{payslip.status}</span>
        </div>
      </div>

      {/* Breakdown Columns */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
        {/* Earnings */}
        <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <h4 className="font-bold text-slate-300 uppercase tracking-wider text-[11px] pb-2 border-b border-slate-800/80">
            Gross Earnings
          </h4>
          <div className="flex justify-between text-slate-400">
            <span>Basic Fixed Salary:</span>
            <span className="font-mono text-slate-200">
              {formatMoney(payslip.basicSalary, currency, { decimals: roundingPrecision })}
            </span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>Allowances:</span>
            <span className="font-mono text-emerald-400">
              +{formatMoney(payslip.allowances, currency, { decimals: roundingPrecision })}
            </span>
          </div>
          <div className="pt-2 border-t border-slate-800 flex justify-between font-bold text-slate-200">
            <span>Total Gross Earnings:</span>
            <span className="font-mono">
              {formatMoney(payslip.grossSalary, currency, { decimals: roundingPrecision })}
            </span>
          </div>
        </div>

        {/* Deductions — Matches PayrollPage semantics (no LOP double-counting) */}
        <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-2.5">
          <h4 className="font-bold text-slate-300 uppercase tracking-wider text-[11px] pb-2 border-b border-slate-800/80">
            Statutory &amp; LOP Deductions
          </h4>
          <div className="flex justify-between text-slate-400">
            <span>Loss of Pay (LOP):</span>
            <span className="font-mono text-amber-400">
              {lopDeduction > 0
                ? formatMoney(-Math.abs(lopDeduction), currency, { decimals: roundingPrecision })
                : formatMoney(0, currency, { decimals: roundingPrecision })}
            </span>
          </div>
          {breakdown && (
            <div className="pl-3 border-l border-slate-800 space-y-1 text-[11px]">
              <div className="flex justify-between text-slate-500">
                <span>↳ Excess Leave Deduction (incl. in LOP):</span>
                <span className="font-mono text-amber-300/90">
                  {formatMoney(breakdown.excessLeaveDeduction || 0, currency, { decimals: roundingPrecision })}
                </span>
              </div>
              <div className="flex justify-between text-slate-500">
                <span>↳ Short-Hours Deduction (incl. in LOP):</span>
                <span className="font-mono text-amber-300/90">
                  {formatMoney(breakdown.shortHoursDeduction || 0, currency, { decimals: roundingPrecision })}
                </span>
              </div>
            </div>
          )}
          <div className="flex justify-between text-slate-400">
            <span>Other Deductions:</span>
            <span className="font-mono text-rose-400">
              {otherDeductions > 0
                ? formatMoney(-Math.abs(otherDeductions), currency, { decimals: roundingPrecision })
                : formatMoney(0, currency, { decimals: roundingPrecision })}
            </span>
          </div>
          <div className="pt-2 border-t border-slate-800 flex justify-between font-bold text-slate-200">
            <span>Total Deductions:</span>
            <span className="font-mono text-rose-300">
              {totalDeductions > 0
                ? formatMoney(-Math.abs(totalDeductions), currency, { decimals: roundingPrecision })
                : formatMoney(0, currency, { decimals: roundingPrecision })}
            </span>
          </div>
        </div>
      </div>

      {/* Structured Reconciliation Breakdown (when derived from persisted notes) */}
      {breakdown && (
        <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
          <div className="flex items-center justify-between">
            <h4 className="font-bold text-slate-300 uppercase tracking-wider text-[11px]">
              Policy &amp; Attendance Reconciliation
            </h4>
            <span className="text-[10px] text-slate-500">Read-only breakdown</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="p-2.5 bg-slate-900/70 border border-slate-800 rounded-lg">
              <span className="text-[10px] text-slate-500 uppercase block">Monthly Leave Allowance</span>
              <span className="font-mono font-semibold text-indigo-300 text-sm">
                {breakdown.monthlyLeaveAllowance !== null ? `${breakdown.monthlyLeaveAllowance} days` : '--'}
              </span>
            </div>
            <div className="p-2.5 bg-slate-900/70 border border-slate-800 rounded-lg">
              <span className="text-[10px] text-slate-500 uppercase block">Short Time Hours</span>
              <span
                className={`font-mono font-semibold text-sm ${
                  (breakdown.shortTimeHours ?? 0) > 0 ? 'text-rose-400' : 'text-slate-200'
                }`}
              >
                {breakdown.shortTimeHours !== null ? `${breakdown.shortTimeHours} hrs` : '--'}
              </span>
            </div>
            <div className="p-2.5 bg-slate-900/70 border border-sky-900/50 rounded-lg">
              <span className="text-[10px] text-sky-400 uppercase block">Extra Time (Informational Only)</span>
              <span className="font-mono font-semibold text-sky-300 text-sm">
                {breakdown.extraTimeHours !== null ? `${breakdown.extraTimeHours} hrs` : '--'}
              </span>
              <span className="text-[10px] text-sky-300/75 block mt-0.5">
                Informational only — never offsets Short Time
              </span>
            </div>
          </div>

          {breakdown.warnings.length > 0 && (
            <div className="space-y-1.5 pt-1">
              {breakdown.warnings.map((warning, idx) => (
                <div
                  key={idx}
                  className="p-2.5 bg-amber-950/40 border border-amber-800/70 rounded-lg flex items-start gap-2 text-[11px] text-amber-200"
                >
                  <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{warning}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Preserved Original Notes */}
      {payslip.notes && (
        <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3.5 text-[11px] space-y-1">
          <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-500">
            Official Reconciliation Notes
          </div>
          <p className="text-slate-300 font-mono leading-relaxed break-words">{payslip.notes}</p>
        </div>
      )}

      {/* Net Salary Summary */}
      <div className="bg-emerald-950/40 border border-emerald-500/30 rounded-xl p-4 flex items-center justify-between">
        <div>
          <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
            Net Disbursed Compensation
          </span>
          <p className="text-xs text-emerald-200/70">Credited to employee bank account / ledger</p>
        </div>
        <div className="text-3xl font-extrabold text-white font-mono">
          {formatMoney(payslip.netSalary, currency, { decimals: roundingPrecision })}
        </div>
      </div>
    </div>
  );
};

export function validateSalaryAdvanceAmount(
  rawAmount: string
): { valid: boolean; amount?: number; error?: string } {
  const numAmount = parseFloat(rawAmount);
  if (isNaN(numAmount) || numAmount <= 0) {
    return {
      valid: false,
      error: 'Please provide a valid non-zero advance amount.',
    };
  }
  return { valid: true, amount: numAmount };
}

export const EmployeeSelfServicePage: React.FC<EmployeeSelfServicePageProps> = ({
  currentUser,
  companyProfile,
}) => {
  const isPreview = Boolean(currentUser.isPreview);
  const baseCurrency = companyProfile?.currency;
  const roundingPrecision = companyProfile?.roundingPrecision;
  const timezone = companyProfile?.timezone;
  const currencySymbol = getCurrencySymbol(baseCurrency);
  const [activeTab, setActiveTab] = useState<'leave' | 'payslips' | 'statement' | 'advances' | 'expenses'>('leave');

  // Filter State (defaulted in company timezone; deterministically UTC if missing/invalid, never browser local)
  const initialCompanyYm = resolveCompanyDefaultYearMonth(timezone);
  const [selectedYear, setSelectedYear] = useState<number>(initialCompanyYm.year);
  const [selectedMonth, setSelectedMonth] = useState<number>(initialCompanyYm.month);
  const hasManuallyChangedPeriodRef = useRef<boolean>(false);
  const lastSyncedTimezoneRef = useRef<string | null>(
    initialCompanyYm.hasValidCompanyTimezone ? (timezone?.trim() || null) : null
  );

  useEffect(() => {
    const sync = syncCompanyTimezoneYearMonth({
      companyTimezone: timezone,
      lastSyncedTimezone: lastSyncedTimezoneRef.current,
      userManuallySelected: hasManuallyChangedPeriodRef.current,
    });
    lastSyncedTimezoneRef.current = sync.nextSyncedTimezone;
    if (sync.shouldUpdate && sync.nextYear !== undefined && sync.nextMonth !== undefined) {
      setSelectedYear(sync.nextYear);
      setSelectedMonth(sync.nextMonth);
    }
  }, [timezone]);

  // Tab 1: Leave & Balance State
  const [leaveSummary, setLeaveSummary] = useState<MonthlyLeaveSummary | null>(null);
  const [leaveRequests, setRequests] = useState<LeaveRequestItem[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<LeaveTypeItem[]>([]);
  const [isLoadingLeave, setIsLoadingLeave] = useState<boolean>(true);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  // Leave Application Modal State
  const [isApplyModalOpen, setIsApplyModalOpen] = useState<boolean>(false);
  const [applyLeaveTypeId, setApplyLeaveTypeId] = useState<string>('');
  const [applyStartDate, setApplyStartDate] = useState<string>('');
  const [applyEndDate, setApplyEndDate] = useState<string>('');
  const [applyTotalDays, setApplyTotalDays] = useState<number>(1);
  const [applyReason, setApplyReason] = useState<string>('');
  const [isSubmittingLeave, setIsSubmittingLeave] = useState<boolean>(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applySuccess, setApplySuccess] = useState<string | null>(null);

  // Tab 2: Payslips State
  const [payslips, setPayslips] = useState<PayslipItem[]>([]);
  const [isLoadingPayslips, setIsLoadingPayslips] = useState<boolean>(false);
  const [payslipsError, setPayslipsError] = useState<string | null>(null);
  const [selectedPayslip, setSelectedPayslip] = useState<PayslipItem | null>(null);

  // Tab 3: Salary Advances (Demo / Preview State)
  const [salaryAdvances, setSalaryAdvances] = useState<DemoSalaryAdvance[]>([]);
  const [isAdvanceModalOpen, setIsAdvanceModalOpen] = useState<boolean>(false);
  const [advanceAmount, setAdvanceAmount] = useState<string>('500.00');
  const [advanceReason, setAdvanceReason] = useState<string>('Emergency home repairs');
  const [advanceMonths, setAdvanceMonths] = useState<number>(2);
  const [advanceError, setAdvanceError] = useState<string | null>(null);

  // Load Leave Data
  const loadLeaveData = useCallback(async () => {
    setIsLoadingLeave(true);
    setLeaveError(null);
    try {
      if (isPreview) {
        const mockSummary: MonthlyLeaveSummary = {
          year: selectedYear,
          month: selectedMonth,
          employeeId: 'emp-preview-01',
          employeeName: currentUser.fullName || 'Preview Employee',
          employeeCode: 'EMP-PREVIEW',
          totalRequestedDays: 3,
          approvedDays: 2,
          pendingDays: 1,
          rejectedDays: 0,
          rejectedCount: 0,
          pendingCount: 1,
          approvedCount: 1,
          totalAnnualEntitlement: 24,
          annualUsedDays: 4,
          annualRemainingBalance: 20,
          excessLeaveDays: 0,
          monthlyLeaveAllowance: 4.0,
          monthApprovedDays: 2,
          monthRemainingLeave: 2,
          monthlyExcessLeaveDays: 0,
          monthlySalary: '4500.00',
          dailySalaryRate: '150.00',
          hourlySalaryRate: '20.00',
          configuredDailyWorkingHours: 7.5,
          shiftSchedule: 'General Shift (09:00 – 16:30)',
          deductibleShortHours: 0,
          incompleteAttendanceCount: 0,
          excessLeaveDeduction: '0.00',
          shortHoursDeduction: '0.00',
          totalSalaryDeductions: '0.00',
          byType: [
            {
              leaveTypeId: 'lt-annual',
              leaveTypeCode: 'AL',
              leaveTypeName: 'Annual Paid Leave',
              isPaid: true,
              annualAllowance: 14,
              monthRequestedDays: 2,
              monthApprovedDays: 2,
              monthPendingDays: 0,
              annualUsedDays: 2,
              annualRemainingDays: 12,
            },
            {
              leaveTypeId: 'lt-sick',
              leaveTypeCode: 'SL',
              leaveTypeName: 'Sick / Medical Leave',
              isPaid: true,
              annualAllowance: 7,
              monthRequestedDays: 1,
              monthApprovedDays: 0,
              monthPendingDays: 1,
              annualUsedDays: 1,
              annualRemainingDays: 6,
            },
            {
              leaveTypeId: 'lt-casual',
              leaveTypeCode: 'CL',
              leaveTypeName: 'Casual Leave',
              isPaid: true,
              annualAllowance: 3,
              monthRequestedDays: 0,
              monthApprovedDays: 0,
              monthPendingDays: 0,
              annualUsedDays: 1,
              annualRemainingDays: 2,
            },
          ],
        };
        setLeaveSummary(mockSummary);

        const mockTypes: LeaveTypeItem[] = [
          {
            id: 'lt-annual',
            companyId: 'preview-co',
            code: 'AL',
            name: 'Annual Paid Leave',
            description: 'Standard yearly paid leave',
            isPaid: true,
            defaultAllowance: 14,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'lt-sick',
            companyId: 'preview-co',
            code: 'SL',
            name: 'Sick / Medical Leave',
            description: 'Medical necessity and recovery',
            isPaid: true,
            defaultAllowance: 7,
            isActive: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ];
        setLeaveTypes(mockTypes);

        const mockRequests: LeaveRequestItem[] = [
          {
            id: 'req-01',
            companyId: 'preview-co',
            employeeId: 'emp-preview-01',
            employeeCode: 'EMP-PREVIEW',
            employeeName: currentUser.fullName || 'Preview Employee',
            leaveTypeId: 'lt-annual',
            leaveTypeCode: 'AL',
            leaveTypeName: 'Annual Paid Leave',
            startDate: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-10`,
            endDate: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-11`,
            totalDays: 2,
            reason: 'Personal family commitment',
            status: 'APPROVED',
            reviewedByUserId: 'admin-01',
            reviewedByUserName: 'HR Director',
            reviewedAt: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-05T10:00:00Z`,
            rejectionReason: null,
            createdAt: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-04T12:00:00Z`,
            updatedAt: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-05T10:00:00Z`,
          },
          {
            id: 'req-02',
            companyId: 'preview-co',
            employeeId: 'emp-preview-01',
            employeeCode: 'EMP-PREVIEW',
            employeeName: currentUser.fullName || 'Preview Employee',
            leaveTypeId: 'lt-sick',
            leaveTypeCode: 'SL',
            leaveTypeName: 'Sick / Medical Leave',
            startDate: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-25`,
            endDate: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-25`,
            totalDays: 1,
            reason: 'Dental checkup and recovery',
            status: 'PENDING',
            reviewedByUserId: null,
            reviewedByUserName: null,
            reviewedAt: null,
            rejectionReason: null,
            createdAt: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-20T08:30:00Z`,
            updatedAt: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-20T08:30:00Z`,
          },
        ];
        setRequests(mockRequests);
      } else {
        const [summaryRes, typesRes, requestsRes] = await Promise.all([
          api.getLeaveSummary({ year: selectedYear, month: selectedMonth }),
          api.getLeaveTypes(),
          api.getLeaveRequests({
            startDate: `${selectedYear}-${String(selectedMonth).padStart(2, '0')}-01`,
            limit: 50,
          }),
        ]);
        setLeaveSummary(summaryRes);
        setLeaveTypes(typesRes.filter((t: LeaveTypeItem) => t.isActive));
        setRequests(requestsRes.items || []);
      }
    } catch (err: unknown) {
      const apiErr = err as ApiError;
      setLeaveError(apiErr.message || 'Failed to load leave records.');
    } finally {
      setIsLoadingLeave(false);
    }
  }, [isPreview, selectedYear, selectedMonth, currentUser.fullName]);

  // Load Payslips Data
  const loadPayslips = useCallback(async () => {
    setIsLoadingPayslips(true);
    setPayslipsError(null);
    try {
      if (isPreview) {
        const mockPayslips: PayslipItem[] = [
          {
            id: 'ps-preview-jan',
            companyId: 'preview-co',
            payrollPeriodId: 'pp-preview-jan',
            payrollPeriodName: 'January 2026',
            payrollPeriodMonth: 1,
            payrollPeriodYear: 2026,
            employeeId: 'emp-preview-01',
            employeeCode: 'EMP-PREVIEW',
            employeeName: currentUser.fullName || 'Preview Employee',
            basicSalary: '3500.00',
            allowances: '500.00',
            overtimePay: '0.00',
            grossSalary: '4000.00',
            deductions: '0.00',
            lossOfPayDeduction: '0.00',
            netSalary: '4000.00',
            status: 'APPROVED',
            paymentMethod: 'BANK_TRANSFER',
            paymentDate: '2026-01-31',
            ledgerId: 'led-emp-01',
            ledgerName: 'Employee Payable - John Doe',
            journalEntryId: 'je-01',
            journalVoucherNumber: 'JV-2026-0004',
            notes: 'Processed and settled via regular direct deposit',
            createdAt: '2026-01-31T18:00:00Z',
            updatedAt: '2026-01-31T18:00:00Z',
          },
        ];
        setPayslips(mockPayslips);
      } else {
        const data = await api.getMyPayslips({ year: selectedYear });
        setPayslips(data || []);
      }
    } catch (err: unknown) {
      const apiErr = err as ApiError;
      setPayslipsError(apiErr.message || 'Failed to load employee payslips.');
    } finally {
      setIsLoadingPayslips(false);
    }
  }, [isPreview, selectedYear, currentUser.fullName]);

  // Initial Load & Tab Switching
  useEffect(() => {
    if (activeTab === 'leave') {
      loadLeaveData();
    } else if (activeTab === 'payslips') {
      loadPayslips();
    }
  }, [activeTab, loadLeaveData, loadPayslips]);

  // Seed Initial Demo Salary Advances
  useEffect(() => {
    setSalaryAdvances([
      {
        id: 'ADV-2026-001',
        employeeCode: currentUser.fullName ? 'EMP-PREVIEW' : 'EMP-001',
        employeeName: currentUser.fullName || 'John Employee',
        amount: 800.0,
        reason: 'Medical procedure copayment for dependent',
        requestedDate: '2026-01-15',
        disbursedDate: '2026-01-16',
        repaymentMonths: 2,
        monthlyDeduction: 400.0,
        status: 'DISBURSED',
        remarks: 'Approved by Finance Director; deduction scheduled for Jan/Feb payroll',
        isSimulated: true,
      },
      {
        id: 'ADV-2026-002',
        employeeCode: currentUser.fullName ? 'EMP-PREVIEW' : 'EMP-001',
        employeeName: currentUser.fullName || 'John Employee',
        amount: 350.0,
        reason: 'Relocation deposit assistance',
        requestedDate: '2026-02-01',
        disbursedDate: null,
        repaymentMonths: 1,
        monthlyDeduction: 350.0,
        status: 'PENDING_APPROVAL',
        remarks: null,
        isSimulated: true,
      },
    ]);
  }, [currentUser.fullName]);

  // Recalculate Leave Duration when dates change
  useEffect(() => {
    if (applyStartDate && applyEndDate) {
      const s = new Date(applyStartDate);
      const e = new Date(applyEndDate);
      if (!isNaN(s.getTime()) && !isNaN(e.getTime()) && e.getTime() >= s.getTime()) {
        const diff = Math.round((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24)) + 1;
        setApplyTotalDays(Math.max(1, diff));
      }
    }
  }, [applyStartDate, applyEndDate]);

  // Handle Leave Submission
  const handleApplyLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    setApplyError(null);
    setApplySuccess(null);

    if (!applyLeaveTypeId) {
      setApplyError('Please select a leave category.');
      return;
    }
    if (!applyStartDate || !applyEndDate) {
      setApplyError('Please specify both start and end dates.');
      return;
    }
    if (applyEndDate < applyStartDate) {
      setApplyError('End date cannot precede start date.');
      return;
    }

    setIsSubmittingLeave(true);
    try {
      if (isPreview) {
        const selectedType = leaveTypes.find((t) => t.id === applyLeaveTypeId);
        const newReq: LeaveRequestItem = {
          id: `req-sim-${Date.now()}`,
          companyId: 'preview-co',
          employeeId: 'emp-preview-01',
          employeeCode: 'EMP-PREVIEW',
          employeeName: currentUser.fullName || 'Preview Employee',
          leaveTypeId: applyLeaveTypeId,
          leaveTypeCode: selectedType?.code || 'LV',
          leaveTypeName: selectedType?.name || 'General Leave',
          startDate: applyStartDate,
          endDate: applyEndDate,
          totalDays: applyTotalDays,
          reason: applyReason || null,
          status: 'PENDING',
          reviewedByUserId: null,
          reviewedByUserName: null,
          reviewedAt: null,
          rejectionReason: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        setRequests((prev) => [newReq, ...prev]);
        setApplySuccess('Leave application submitted successfully in Preview session (in-memory).');
      } else {
        await api.submitLeaveRequest({
          leaveTypeId: applyLeaveTypeId,
          startDate: applyStartDate,
          endDate: applyEndDate,
          totalDays: applyTotalDays,
          reason: applyReason || null,
        });
        setApplySuccess('Leave request submitted successfully. It has been routed to your manager for review.');
        await loadLeaveData();
      }

      setTimeout(() => {
        setIsApplyModalOpen(false);
        setApplyReason('');
        setApplyStartDate('');
        setApplyEndDate('');
        setApplySuccess(null);
      }, 1500);
    } catch (err: unknown) {
      const apiErr = err as ApiError;
      setApplyError(apiErr.message || 'Failed to submit leave request.');
    } finally {
      setIsSubmittingLeave(false);
    }
  };

  // Handle Salary Advance Simulation Submission
  const handleApplyAdvance = (e: React.FormEvent) => {
    e.preventDefault();
    const validation = validateSalaryAdvanceAmount(advanceAmount);
    if (!validation.valid || validation.amount === undefined) {
      setAdvanceError(validation.error || 'Please provide a valid non-zero advance amount.');
      return;
    }

    setAdvanceError(null);
    const numAmount = validation.amount;
    const monthly = parseFloat((numAmount / advanceMonths).toFixed(2));
    const newAdv: DemoSalaryAdvance = {
      id: `ADV-${new Date().getFullYear()}-${String(salaryAdvances.length + 1).padStart(3, '0')}`,
      employeeCode: currentUser.fullName ? 'EMP-PREVIEW' : 'EMP-001',
      employeeName: currentUser.fullName || 'John Employee',
      amount: numAmount,
      reason: advanceReason || 'Short-term financial requirement',
      requestedDate: new Date().toISOString().split('T')[0],
      disbursedDate: null,
      repaymentMonths: advanceMonths,
      monthlyDeduction: monthly,
      status: 'PENDING_APPROVAL',
      remarks: null,
      isSimulated: true,
    };

    setSalaryAdvances((prev) => [newAdv, ...prev]);
    setIsAdvanceModalOpen(false);
  };

  const monthsList = [
    { value: 1, label: 'January' },
    { value: 2, label: 'February' },
    { value: 3, label: 'March' },
    { value: 4, label: 'April' },
    { value: 5, label: 'May' },
    { value: 6, label: 'June' },
    { value: 7, label: 'July' },
    { value: 8, label: 'August' },
    { value: 9, label: 'September' },
    { value: 10, label: 'October' },
    { value: 11, label: 'November' },
    { value: 12, label: 'December' },
  ];

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-3">
              <div className="p-2.5 bg-indigo-500/10 border border-indigo-500/20 rounded-lg text-indigo-400">
                <CalendarCheck className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-xl font-bold text-white tracking-tight">
                  Employee Self-Service (ESS)
                </h1>
                <p className="text-sm text-slate-400">
                  Manage your personal leaves, attendance summary, compensation payslips, and workplace requests.
                </p>
              </div>
            </div>
          </div>

          {/* User Profile Badge */}
          <div className="flex items-center gap-3 bg-slate-950/70 border border-slate-800 px-4 py-2 rounded-lg text-xs">
            <div className="w-8 h-8 rounded-full bg-indigo-600/30 border border-indigo-500/40 flex items-center justify-center font-bold text-indigo-300">
              {(currentUser.fullName || currentUser.email || 'E').charAt(0).toUpperCase()}
            </div>
            <div>
              <div className="font-semibold text-slate-200">
                {currentUser.fullName || currentUser.email}
              </div>
              <div className="text-slate-500 font-mono text-[11px]">
                Role: {currentUser.role}
              </div>
            </div>
          </div>
        </div>

        {/* Portal Navigation Tabs */}
        <div className="flex flex-wrap gap-2 mt-6 pt-5 border-t border-slate-800">
          <button
            onClick={() => setActiveTab('leave')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
              activeTab === 'leave'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-500/30'
                : 'bg-slate-950/60 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800/80'
            }`}
          >
            <CalendarCheck className="w-4 h-4" />
            Leave & Entitlement Summary
          </button>

          <button
            onClick={() => setActiveTab('payslips')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
              activeTab === 'payslips'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-500/30'
                : 'bg-slate-950/60 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800/80'
            }`}
          >
            <DollarSign className="w-4 h-4" />
            My Payslips & Compensation
          </button>

          <button
            onClick={() => setActiveTab('statement')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
              activeTab === 'statement'
                ? 'bg-indigo-600 text-white shadow-sm shadow-indigo-500/30'
                : 'bg-slate-950/60 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800/80'
            }`}
          >
            <BookOpen className="w-4 h-4" />
            Account Statement
          </button>

          <button
            onClick={() => setActiveTab('advances')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
              activeTab === 'advances'
                ? 'bg-amber-600 text-white shadow-sm shadow-amber-500/30'
                : 'bg-slate-950/60 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800/80'
            }`}
          >
            <CreditCard className="w-4 h-4" />
            Salary Advances
            <span className="text-[10px] px-1.5 py-0.2 bg-amber-500/20 text-amber-300 rounded font-normal">
              Stage 2 Design
            </span>
          </button>

          <button
            onClick={() => setActiveTab('expenses')}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-all ${
              activeTab === 'expenses'
                ? 'bg-emerald-600 text-white shadow-sm shadow-emerald-500/30'
                : 'bg-slate-950/60 hover:bg-slate-800 text-slate-400 hover:text-slate-200 border border-slate-800/80'
            }`}
          >
            <Receipt className="w-4 h-4" />
            Expense Reimbursements
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: LEAVE & ENTITLEMENT SUMMARY                                        */}
      {/* ========================================================================= */}
      {activeTab === 'leave' && (
        <div className="space-y-6">
          {/* Controls Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-4 rounded-xl">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-slate-400">Target Month:</span>
              <select
                value={selectedMonth}
                onChange={(e) => {
                  hasManuallyChangedPeriodRef.current = true;
                  setSelectedMonth(Number(e.target.value));
                }}
                className="bg-slate-950 border border-slate-800 text-slate-200 text-xs rounded-lg px-3 py-1.5 focus:outline-none focus:border-indigo-500"
              >
                {monthsList.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>

              <select
                value={selectedYear}
                onChange={(e) => {
                  hasManuallyChangedPeriodRef.current = true;
                  setSelectedYear(Number(e.target.value));
                }}
                className="bg-slate-950 border border-slate-800 text-slate-200 text-xs rounded-lg px-3 py-1.5 focus:outline-none focus:border-indigo-500"
              >
                <option value={2025}>2025</option>
                <option value={2026}>2026</option>
                <option value={2027}>2027</option>
              </select>

              <button
                onClick={loadLeaveData}
                disabled={isLoadingLeave}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
                title="Refresh summary"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingLeave ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <button
              onClick={() => {
                setIsApplyModalOpen(true);
                if (leaveTypes.length > 0 && !applyLeaveTypeId) {
                  setApplyLeaveTypeId(leaveTypes[0].id);
                }
              }}
              className="flex items-center gap-2 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold px-4 py-2 rounded-lg shadow-sm transition-all shadow-indigo-600/30"
            >
              <Plus className="w-4 h-4" />
              Apply for Leave
            </button>
          </div>

          {/* Error Message */}
          {leaveError && (
            <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{leaveError}</span>
            </div>
          )}

          {/* Top Monthly Metrics Grid */}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            {/* Total Annual Entitlement */}
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                Total Entitlement
              </div>
              <div className="mt-2 text-2xl font-bold text-white">
                {leaveSummary ? leaveSummary.totalAnnualEntitlement : '--'}
                <span className="text-xs font-normal text-slate-500 ml-1">days/yr</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">Company policy quota</div>
            </div>

            {/* Approved Leave Used */}
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="text-[11px] font-medium text-emerald-400 uppercase tracking-wider">
                Approved (Month)
              </div>
              <div className="mt-2 text-2xl font-bold text-emerald-300">
                {leaveSummary ? leaveSummary.approvedDays : '--'}
                <span className="text-xs font-normal text-emerald-500 ml-1">days</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                {leaveSummary?.approvedCount || 0} approved request(s)
              </div>
            </div>

            {/* Pending Approvals */}
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="text-[11px] font-medium text-amber-400 uppercase tracking-wider">
                Pending Review
              </div>
              <div className="mt-2 text-2xl font-bold text-amber-300">
                {leaveSummary ? leaveSummary.pendingDays : '--'}
                <span className="text-xs font-normal text-amber-500 ml-1">days</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                {leaveSummary?.pendingCount || 0} awaiting manager action
              </div>
            </div>

            {/* Remaining Annual Balance */}
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-sm">
              <div className="text-[11px] font-medium text-indigo-400 uppercase tracking-wider">
                Remaining Balance
              </div>
              <div className="mt-2 text-2xl font-bold text-indigo-300">
                {leaveSummary ? leaveSummary.annualRemainingBalance : '--'}
                <span className="text-xs font-normal text-indigo-500 ml-1">days left</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-400">
                Used {leaveSummary?.annualUsedDays || 0} days YTD
              </div>
            </div>

            {/* Excess Leave Days */}
            <div className={`rounded-xl p-4 shadow-sm border ${
              (leaveSummary?.excessLeaveDays || 0) > 0
                ? 'bg-rose-950/40 border-rose-800/80 text-rose-200'
                : 'bg-slate-900 border-slate-800 text-slate-400'
            }`}>
              <div className="text-[11px] font-medium uppercase tracking-wider">
                Excess Leave
              </div>
              <div className={`mt-2 text-2xl font-bold ${
                (leaveSummary?.excessLeaveDays || 0) > 0 ? 'text-rose-400' : 'text-slate-300'
              }`}>
                {leaveSummary ? leaveSummary.excessLeaveDays : '--'}
                <span className="text-xs font-normal text-slate-500 ml-1">days</span>
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                {(leaveSummary?.excessLeaveDays || 0) > 0
                  ? 'Subject to Loss of Pay (LOP)'
                  : 'Within approved allowance'}
              </div>
            </div>
          </div>

          {/* Leave Type Breakdown Cards */}
          {leaveSummary?.byType && leaveSummary.byType.length > 0 && (
            <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-sm space-y-4">
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                <Layers className="w-4 h-4 text-indigo-400" />
                Leave Balances by Category ({selectedYear})
              </h2>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {leaveSummary.byType.map((cat) => {
                  const usedPct = cat.annualAllowance > 0
                    ? Math.min(100, Math.round((cat.annualUsedDays / cat.annualAllowance) * 100))
                    : 0;

                  return (
                    <div
                      key={cat.leaveTypeId}
                      className="bg-slate-950 border border-slate-800 rounded-lg p-4 space-y-3"
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="font-semibold text-slate-200 text-sm">{cat.leaveTypeName}</div>
                          <div className="text-[11px] text-slate-500 font-mono">
                            Code: {cat.leaveTypeCode} • {cat.isPaid ? 'Paid Leave' : 'Unpaid'}
                          </div>
                        </div>
                        <span className="text-xs font-bold text-slate-200 bg-slate-900 px-2 py-1 rounded border border-slate-800">
                          {cat.annualRemainingDays} / {cat.annualAllowance}d
                        </span>
                      </div>

                      {/* Progress bar */}
                      <div className="space-y-1">
                        <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${
                              usedPct >= 90 ? 'bg-rose-500' : usedPct >= 70 ? 'bg-amber-500' : 'bg-indigo-500'
                            }`}
                            style={{ width: `${usedPct}%` }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px] text-slate-500">
                          <span>Used: {cat.annualUsedDays}d</span>
                          <span>{usedPct}% utilized</span>
                        </div>
                      </div>

                      <div className="text-[11px] text-slate-400 border-t border-slate-900 pt-2 flex justify-between">
                        <span>This Month:</span>
                        <span className="font-semibold text-indigo-300">
                          {cat.monthApprovedDays}d approved • {cat.monthPendingDays}d pending
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Monthly Working Schedule & Salary Deduction Breakdown */}
          {leaveSummary && (
            <EssMonthlyWorkingHoursSummaryCard
              leaveSummary={leaveSummary}
              selectedYear={selectedYear}
              selectedMonth={selectedMonth}
              baseCurrency={baseCurrency}
              roundingPrecision={roundingPrecision}
            />
          )}

          {/* Leave Requests Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-sm">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-white">Your Leave Applications</h2>
                <p className="text-xs text-slate-400">
                  Review historical requests, current approvals, and manager feedback.
                </p>
              </div>
              <span className="text-xs text-slate-500 font-mono">
                {leaveRequests.length} record(s)
              </span>
            </div>

            {isLoadingLeave ? (
              <div className="py-12 flex justify-center">
                <LoadingSpinner />
              </div>
            ) : leaveRequests.length === 0 ? (
              <div className="py-10">
                <EmptyState
                  title="No leave applications found"
                  description="You have not submitted any leave requests for this period."
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/50 text-slate-400 uppercase tracking-wider text-[11px]">
                      <th className="py-3 px-4">Leave Type</th>
                      <th className="py-3 px-4">Duration</th>
                      <th className="py-3 px-4">Days</th>
                      <th className="py-3 px-4">Reason</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Review Remarks</th>
                      <th className="py-3 px-4">Applied Date</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-300">
                    {leaveRequests.map((req) => (
                      <tr key={req.id} className="hover:bg-slate-800/30 transition-colors">
                        <td className="py-3 px-4">
                          <span className="font-semibold text-slate-200">
                            {req.leaveTypeName || req.leaveTypeCode}
                          </span>
                          <span className="block text-[10px] text-slate-500 font-mono">
                            {req.leaveTypeCode}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          {req.startDate} <span className="text-slate-600">to</span> {req.endDate}
                        </td>
                        <td className="py-3 px-4 font-semibold text-slate-200">
                          {req.totalDays} day{req.totalDays > 1 ? 's' : ''}
                        </td>
                        <td className="py-3 px-4 text-slate-400 max-w-xs truncate" title={req.reason || ''}>
                          {req.reason || '--'}
                        </td>
                        <td className="py-3 px-4">
                          {req.status === 'APPROVED' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                              <CheckCircle2 className="w-3 h-3" />
                              Approved
                            </span>
                          )}
                          {req.status === 'PENDING' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
                              <Clock className="w-3 h-3" />
                              Pending Review
                            </span>
                          )}
                          {req.status === 'REJECTED' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-rose-500/10 text-rose-400 border border-rose-500/20">
                              <XCircle className="w-3 h-3" />
                              Rejected
                            </span>
                          )}
                          {req.status === 'CANCELLED' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-slate-500/10 text-slate-400 border border-slate-500/20">
                              Cancelled
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-slate-400">
                          {req.status === 'REJECTED' ? (
                            <span className="text-rose-300 italic">{req.rejectionReason || 'No remark'}</span>
                          ) : req.reviewedByUserName ? (
                            <span className="text-[11px]">By {req.reviewedByUserName}</span>
                          ) : (
                            '--'
                          )}
                        </td>
                        <td
                          className="py-3 px-4 text-slate-500 font-mono text-[11px]"
                          title={req.createdAt ? `UTC: ${formatUtcTimestamp(req.createdAt)}` : undefined}
                        >
                          {req.createdAt ? formatDateInTimezone(req.createdAt, timezone) : '--'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: MY PAYSLIPS & COMPENSATION                                         */}
      {/* ========================================================================= */}
      {activeTab === 'payslips' && (
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-4 rounded-xl">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-slate-400">Filter Year:</span>
              <select
                value={selectedYear}
                onChange={(e) => {
                  hasManuallyChangedPeriodRef.current = true;
                  setSelectedYear(Number(e.target.value));
                }}
                className="bg-slate-950 border border-slate-800 text-slate-200 text-xs rounded-lg px-3 py-1.5 focus:outline-none focus:border-indigo-500"
              >
                <option value={2025}>2025</option>
                <option value={2026}>2026</option>
                <option value={2027}>2027</option>
              </select>

              <button
                onClick={loadPayslips}
                disabled={isLoadingPayslips}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
                title="Refresh payslips"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingPayslips ? 'animate-spin' : ''}`} />
              </button>
            </div>

            <div className="text-xs text-slate-400">
              Official Payroll Records • Backed by General Ledger Journal Entries
            </div>
          </div>

          {payslipsError && (
            <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{payslipsError}</span>
            </div>
          )}

          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-sm">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-white">Compensation Payslip History</h2>
                <p className="text-xs text-slate-400">
                  Click on any payslip to inspect full line item breakdown and print official voucher.
                </p>
              </div>
              <span className="text-xs text-slate-500 font-mono">
                {payslips.length} payslip(s)
              </span>
            </div>

            {isLoadingPayslips ? (
              <div className="py-12 flex justify-center">
                <LoadingSpinner />
              </div>
            ) : payslips.length === 0 ? (
              <div className="py-10">
                <EmptyState
                  title="No payslips available"
                  description="No approved payslips have been released for this fiscal year yet."
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 bg-slate-950/50 text-slate-400 uppercase tracking-wider text-[11px]">
                      <th className="py-3 px-4">Period</th>
                      <th className="py-3 px-4">Gross Salary</th>
                      <th className="py-3 px-4">Allowances</th>
                      <th className="py-3 px-4">Total Deductions</th>
                      <th className="py-3 px-4">LOP (Included)</th>
                      <th className="py-3 px-4">Net Payout</th>
                      <th className="py-3 px-4">Status</th>
                      <th className="py-3 px-4">Voucher</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 text-slate-300">
                    {payslips.map((ps) => (
                      <tr key={ps.id} className="hover:bg-slate-800/30 transition-colors">
                        <td className="py-3 px-4 font-semibold text-slate-200">
                          {ps.payrollPeriodName || `${ps.payrollPeriodYear}-${String(ps.payrollPeriodMonth).padStart(2, '0')}`}
                        </td>
                        <td className="py-3 px-4 font-mono">
                          {formatMoney(ps.grossSalary, baseCurrency, { decimals: roundingPrecision })}
                        </td>
                        <td className="py-3 px-4 font-mono text-emerald-400">
                          +{formatMoney(ps.allowances, baseCurrency, { decimals: roundingPrecision })}
                        </td>
                        <td className="py-3 px-4 font-mono text-rose-400">
                          {formatMoney(-Math.abs(Number(ps.deductions)), baseCurrency, { decimals: roundingPrecision })}
                        </td>
                        <td className="py-3 px-4 font-mono text-amber-400">
                          {parseFloat(ps.lossOfPayDeduction) > 0
                            ? formatMoney(-Math.abs(Number(ps.lossOfPayDeduction)), baseCurrency, { decimals: roundingPrecision })
                            : formatMoney(0, baseCurrency, { decimals: roundingPrecision })}
                        </td>
                        <td className="py-3 px-4 font-mono font-bold text-white text-sm">
                          {formatMoney(ps.netSalary, baseCurrency, { decimals: roundingPrecision })}
                        </td>
                        <td className="py-3 px-4">
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                            {ps.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-slate-400 font-mono text-[11px]">
                          {ps.journalVoucherNumber || '--'}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            onClick={() => setSelectedPayslip(ps)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-indigo-300 hover:text-white rounded-lg text-xs font-medium transition-colors"
                          >
                            <FileText className="w-3.5 h-3.5" />
                            View Voucher
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: SALARY ADVANCES (STAGE 2 DESIGN & INTERACTIVE PREVIEW)             */}
      {/* ========================================================================= */}
      {activeTab === 'advances' && (
        <div className="space-y-6">
          {/* Informational Banner */}
          <div className="bg-amber-950/40 border border-amber-600/40 rounded-xl p-5 text-xs text-amber-200 space-y-2">
            <div className="flex items-center gap-2 font-bold text-amber-100 text-sm">
              <ShieldAlert className="w-4 h-4 text-amber-400" />
              Stage 2 Proposed Relational Architecture — Salary Advance Workflow
            </div>
            <p className="text-amber-300/90 leading-relaxed">
              In accordance with ERP accounting integrity standards, salary advances are NOT stored in arbitrary JSON or Payslip text.
              A dedicated relational model (<code className="bg-amber-900/60 px-1 py-0.5 rounded font-mono text-amber-200">SalaryAdvance</code>)
              has been architected for Stage 2 to ensure:
            </p>
            <ul className="list-disc list-inside space-y-1 text-amber-300/80 ml-2">
              <li>Strict status lifecycle: <span className="font-mono text-amber-200">PENDING_APPROVAL → DISBURSED → REPAID</span></li>
              <li>Only <strong>DISBURSED</strong> advances can be scheduled for payroll deduction (prevents premature clawbacks).</li>
              <li>Atomic single-repayment tracking ensures an advance cannot be deducted twice across payroll cycles.</li>
              <li>Integration with double-entry accounting: Debit Employee Advance Asset, Credit Cash/Bank.</li>
            </ul>
          </div>

          <div className="flex items-center justify-between bg-slate-900 border border-slate-800 p-4 rounded-xl">
            <div>
              <h2 className="text-sm font-bold text-white">Salary Advance Requests</h2>
              <p className="text-xs text-slate-400">
                Interactive preview of employee advance application and repayment tracking.
              </p>
            </div>
            <button
              onClick={() => {
                setAdvanceError(null);
                setIsAdvanceModalOpen(true);
              }}
              className="flex items-center gap-2 bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold px-4 py-2 rounded-lg shadow-sm transition-all shadow-amber-600/30"
            >
              <Plus className="w-4 h-4" />
              Request Salary Advance (Demo)
            </button>
          </div>

          {/* Advances Table */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-sm">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/50 text-slate-400 uppercase tracking-wider text-[11px]">
                  <th className="py-3 px-4">Advance ID</th>
                  <th className="py-3 px-4">Amount</th>
                  <th className="py-3 px-4">Repayment Schedule</th>
                  <th className="py-3 px-4">Reason</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Disbursed Date</th>
                  <th className="py-3 px-4">Accounting Audit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-slate-300">
                {salaryAdvances.map((adv) => (
                  <tr key={adv.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-4 font-mono font-semibold text-slate-200">
                      {adv.id}
                    </td>
                    <td className="py-3 px-4 font-mono font-bold text-amber-300 text-sm">
                      {formatMoney(adv.amount, baseCurrency, { decimals: roundingPrecision })}
                    </td>
                    <td className="py-3 px-4 text-slate-300">
                      {formatMoney(adv.monthlyDeduction, baseCurrency, { decimals: roundingPrecision })}/mo × {adv.repaymentMonths} mo
                    </td>
                    <td className="py-3 px-4 text-slate-400 max-w-xs truncate" title={adv.reason}>
                      {adv.reason}
                    </td>
                    <td className="py-3 px-4">
                      {adv.status === 'DISBURSED' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                          <CheckCircle2 className="w-3 h-3" />
                          Disbursed (Active)
                        </span>
                      )}
                      {adv.status === 'PENDING_APPROVAL' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-400 border border-amber-500/20">
                          <Clock className="w-3 h-3" />
                          Pending Review
                        </span>
                      )}
                      {adv.status === 'REPAID' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
                          Repaid via Payroll
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-400 font-mono text-[11px]">
                      {adv.disbursedDate || 'Awaiting disbursement'}
                    </td>
                    <td className="py-3 px-4">
                      <span className="text-[10px] font-mono px-2 py-0.5 bg-slate-800 text-slate-400 rounded">
                        In-Memory Simulation
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: EXPENSE CLAIMS & REIMBURSEMENTS (PRODUCTION DATABASE-BACKED)       */}
      {/* ========================================================================= */}
      {activeTab === 'expenses' && (
        <ExpenseModuleView currentUser={currentUser} companyProfile={companyProfile} />
      )}

      {/* ========================================================================= */}
      {/* TAB 5: EMPLOYEE ACCOUNT STATEMENT (SINGLE ACCOUNTING ENGINE)              */}
      {/* ========================================================================= */}
      {activeTab === 'statement' && (
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-sm space-y-4">
          <div>
            <h2 className="text-base font-bold text-white flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-indigo-400" />
              My Account Statement
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Official statement of your Employee Main Ledger showing posted salary accruals, settlements, expense ledger movements, and running balance.
            </p>
          </div>
          <EmployeeAccountStatementView
            mode="self"
            baseCurrency={baseCurrency}
            roundingPrecision={roundingPrecision}
            timezone={timezone}
            companyName={companyProfile?.name}
          />
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: APPLY FOR LEAVE                                                    */}
      {/* ========================================================================= */}
      {isApplyModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-lg w-full p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <CalendarCheck className="w-5 h-5 text-indigo-400" />
                <h3 className="text-base font-bold text-white">Apply for Leave</h3>
              </div>
              <button
                onClick={() => setIsApplyModalOpen(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {applyError && (
              <div className="p-3 bg-rose-500/10 border border-rose-500/20 text-rose-300 rounded-lg text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{applyError}</span>
              </div>
            )}

            {applySuccess && (
              <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 rounded-lg text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{applySuccess}</span>
              </div>
            )}

            <form onSubmit={handleApplyLeave} className="space-y-4 text-xs">
              <div>
                <label className="block text-slate-300 font-medium mb-1.5">
                  Leave Type Category *
                </label>
                <select
                  value={applyLeaveTypeId}
                  onChange={(e) => setApplyLeaveTypeId(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-indigo-500 focus:outline-none"
                  required
                >
                  {leaveTypes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.code}) • {t.isPaid ? 'Paid' : 'Unpaid'} ({t.defaultAllowance} days allowance)
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 font-medium mb-1.5">
                    Start Date *
                  </label>
                  <input
                    type="date"
                    value={applyStartDate}
                    onChange={(e) => setApplyStartDate(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-indigo-500 focus:outline-none"
                    required
                  />
                </div>
                <div>
                  <label className="block text-slate-300 font-medium mb-1.5">
                    End Date *
                  </label>
                  <input
                    type="date"
                    value={applyEndDate}
                    onChange={(e) => setApplyEndDate(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-indigo-500 focus:outline-none"
                    required
                  />
                </div>
              </div>

              <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-lg flex items-center justify-between">
                <span className="text-slate-400">Calculated Working Days:</span>
                <span className="text-sm font-bold text-indigo-300 font-mono">
                  {applyTotalDays} Day{applyTotalDays > 1 ? 's' : ''}
                </span>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1.5">
                  Reason for Absence
                </label>
                <textarea
                  value={applyReason}
                  onChange={(e) => setApplyReason(e.target.value)}
                  placeholder="Please state the reason for your leave request..."
                  rows={3}
                  className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setIsApplyModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingLeave}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-sm transition-all flex items-center gap-1.5"
                >
                  {isSubmittingLeave ? <LoadingSpinner /> : 'Submit Application'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: PAYSLIP VOUCHER DETAIL                                             */}
      {/* ========================================================================= */}
      {selectedPayslip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-in fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-6 shadow-2xl">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <DollarSign className="w-5 h-5 text-indigo-400" />
                <div>
                  <h3 className="text-base font-bold text-white">Employee Compensation Voucher</h3>
                  <p className="text-xs text-slate-400">
                    Period: {selectedPayslip.payrollPeriodName} • Voucher #{selectedPayslip.journalVoucherNumber || 'N/A'}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setSelectedPayslip(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <EssPayslipVoucherContent
              payslip={selectedPayslip}
              baseCurrency={baseCurrency}
              roundingPrecision={roundingPrecision}
            />

            <div className="flex justify-between items-center pt-3 border-t border-slate-800">
              <span className="text-[11px] text-slate-500 font-mono">
                Ledger: {selectedPayslip.ledgerName || 'Payroll Payable Clearing'}
              </span>
              <button
                onClick={() => window.print()}
                className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold shadow-sm transition-all"
              >
                <Printer className="w-4 h-4" />
                Print Voucher
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* MODAL: REQUEST SALARY ADVANCE (DEMO SIMULATION)                          */}
      {/* ========================================================================= */}
      {isAdvanceModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-in fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-2">
                <CreditCard className="w-5 h-5 text-amber-400" />
                <h3 className="text-base font-bold text-white">Request Salary Advance</h3>
              </div>
              <button
                onClick={() => {
                  setAdvanceError(null);
                  setIsAdvanceModalOpen(false);
                }}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-amber-300/80 bg-amber-950/40 p-3 rounded-lg border border-amber-800/40">
              Note: This is an interactive preview demonstration for Stage 2. Submitted requests are in-memory and will not alter production balances.
            </p>

            {advanceError && (
              <div
                role="alert"
                className="p-3 bg-rose-500/10 border border-rose-500/20 text-rose-300 rounded-lg text-xs flex items-center gap-2"
              >
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{advanceError}</span>
              </div>
            )}

            <form onSubmit={handleApplyAdvance} className="space-y-4 text-xs">
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Requested Advance Amount ({currencySymbol}) *
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="50"
                  max="5000"
                  value={advanceAmount}
                  onChange={(e) => {
                    setAdvanceAmount(e.target.value);
                    if (advanceError) setAdvanceError(null);
                  }}
                  className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 font-mono focus:border-amber-500 focus:outline-none"
                  required
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Repayment Duration (Months) *
                </label>
                <select
                  value={advanceMonths}
                  onChange={(e) => setAdvanceMonths(Number(e.target.value))}
                  className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-amber-500 focus:outline-none"
                >
                  <option value={1}>1 Month (Full deduction on next payroll)</option>
                  <option value={2}>2 Months (50% deduction per cycle)</option>
                  <option value={3}>3 Months (Equal monthly installments)</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Reason for Advance Request *
                </label>
                <textarea
                  value={advanceReason}
                  onChange={(e) => setAdvanceReason(e.target.value)}
                  rows={3}
                  className="w-full bg-slate-950 border border-slate-800 text-slate-200 rounded-lg p-2.5 focus:border-amber-500 focus:outline-none"
                  required
                />
              </div>

              <div className="flex justify-end gap-3 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setAdvanceError(null);
                    setIsAdvanceModalOpen(false);
                  }}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-lg text-xs font-semibold shadow-sm"
                >
                  Submit Demo Request
                </button>
              </div>
            </form>
          </div>
        </div>
      )}


    </div>
  );
};
