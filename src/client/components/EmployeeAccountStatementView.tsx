import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Calendar,
  Download,
  Printer,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import {
  BalanceType,
  EmployeeAccountStatementReport,
  EmployeeStatementSourceType,
  ReportExportFormat,
} from '../../shared/types.ts';
import { formatMoney } from '../../shared/currency.ts';
import { resolveCompanyDefaultYearMonth } from '../../shared/timezone.ts';

export interface EmployeeAccountStatementViewProps {
  mode: 'self' | 'employee';
  employeeId?: string;
  baseCurrency?: string;
  roundingPrecision?: number;
  timezone?: string | null;
  companyName?: string | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function getLastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatBalanceTypeLabel(type: BalanceType, rootType: string): string {
  if (rootType === 'LIABILITY') {
    return type === 'CREDIT' ? 'CR · Payable to Employee' : 'DR · Advance / Overpaid';
  }
  return type === 'CREDIT' ? 'CR' : 'DR';
}

function getSourceStyle(sourceType: EmployeeStatementSourceType): string {
  switch (sourceType) {
    case 'SALARY_POSTING':
      return 'text-indigo-300';
    case 'SALARY_SETTLEMENT':
      return 'text-emerald-300';
    case 'FINAL_SETTLEMENT':
      return 'text-violet-300';
    case 'EXPENSE_CLAIM_ACCRUAL':
      return 'text-sky-300';
    case 'EXPENSE_CLAIM_PAYMENT':
      return 'text-teal-300';
    case 'REVERSAL':
      return 'text-amber-300';
    case 'PAYMENT_VOUCHER':
      return 'text-cyan-300';
    default:
      return 'text-slate-300';
  }
}

export const EmployeeAccountStatementView: React.FC<EmployeeAccountStatementViewProps> = ({
  mode,
  employeeId,
  baseCurrency,
  roundingPrecision = 2,
  timezone,
  companyName,
}) => {
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [statement, setStatement] = useState<EmployeeAccountStatementReport | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isExporting, setIsExporting] = useState<ReportExportFormat | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  const loadStatement = useCallback(
    async (overrideRange?: { fromDate?: string; toDate?: string }) => {
      if (mode === 'employee' && !employeeId) {
        setStatement(null);
        setIsLoading(false);
        return;
      }

      const nextFrom = overrideRange ? overrideRange.fromDate : fromDate;
      const nextTo = overrideRange ? overrideRange.toDate : toDate;
      const queryParams = {
        fromDate: nextFrom || undefined,
        toDate: nextTo || undefined,
      };

      setIsLoading(true);
      setErrorMessage(null);
      setErrorCode(null);

      try {
        const data =
          mode === 'self'
            ? await api.getMyEmployeeStatement(queryParams)
            : await api.getEmployeeStatement(employeeId as string, queryParams);
        setStatement(data);
      } catch (err: unknown) {
        const apiErr = err as ApiError;
        setStatement(null);
        setErrorCode(apiErr?.code || null);
        setErrorMessage(apiErr?.message || 'Failed to load employee account statement.');
      } finally {
        setIsLoading(false);
      }
    },
    [mode, employeeId, fromDate, toDate]
  );

  useEffect(() => {
    void loadStatement({ fromDate: '', toDate: '' });
    // Reload when target employee or mode changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, employeeId]);

  const applyPreset = (preset: 'ALL' | 'MONTH' | 'QUARTER' | 'YEAR') => {
    if (preset === 'ALL') {
      setFromDate('');
      setToDate('');
      void loadStatement({ fromDate: '', toDate: '' });
      return;
    }

    const { year, month } = resolveCompanyDefaultYearMonth(timezone);
    let nextFrom = '';
    let nextTo = '';

    if (preset === 'MONTH') {
      nextFrom = `${year}-${pad2(month)}-01`;
      nextTo = `${year}-${pad2(month)}-${pad2(getLastDayOfMonth(year, month))}`;
    } else if (preset === 'QUARTER') {
      const qStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
      const qEndMonth = qStartMonth + 2;
      nextFrom = `${year}-${pad2(qStartMonth)}-01`;
      nextTo = `${year}-${pad2(qEndMonth)}-${pad2(getLastDayOfMonth(year, qEndMonth))}`;
    } else if (preset === 'YEAR') {
      nextFrom = `${year}-01-01`;
      nextTo = `${year}-12-31`;
    }

    setFromDate(nextFrom);
    setToDate(nextTo);
    void loadStatement({ fromDate: nextFrom, toDate: nextTo });
  };

  const handleFilterSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void loadStatement({ fromDate, toDate });
  };

  const handleExport = async (format: ReportExportFormat) => {
    setIsExporting(format);
    setExportError(null);
    try {
      const { blob, fileName } = await api.downloadReportExport('employee-statement', {
        format,
        employeeId: mode === 'employee' ? employeeId : undefined,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || `employee-statement.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setExportError(
        err instanceof ApiError
          ? err.message
          : `Failed to export statement as ${format.toUpperCase()}.`
      );
    } finally {
      setIsExporting(null);
    }
  };

  const displayCurrency = statement?.currency || baseCurrency || 'USD';

  return (
    <div className="space-y-5 text-xs">
      {/* Filter & Actions Bar */}
      <form
        onSubmit={handleFilterSubmit}
        className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col lg:flex-row lg:items-end justify-between gap-4 print:hidden"
      >
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[10px] uppercase font-semibold text-slate-400 mb-1">
              From Date
            </label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="block text-[10px] uppercase font-semibold text-slate-400 mb-1">
              To Date
            </label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-semibold rounded-lg transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            Apply
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => applyPreset('ALL')}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition cursor-pointer"
          >
            All History
          </button>
          <button
            type="button"
            onClick={() => applyPreset('MONTH')}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition cursor-pointer"
          >
            This Month
          </button>
          <button
            type="button"
            onClick={() => applyPreset('QUARTER')}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition cursor-pointer"
          >
            This Quarter
          </button>
          <button
            type="button"
            onClick={() => applyPreset('YEAR')}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/80 transition cursor-pointer"
          >
            This Year
          </button>
          {statement && (
            <>
              <button
                type="button"
                disabled={isExporting !== null}
                onClick={() => void handleExport('pdf')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-rose-400" />
                <span>{isExporting === 'pdf' ? '...' : 'PDF'}</span>
              </button>
              <button
                type="button"
                disabled={isExporting !== null}
                onClick={() => void handleExport('xlsx')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-emerald-400" />
                <span>{isExporting === 'xlsx' ? '...' : 'XLSX'}</span>
              </button>
              <button
                type="button"
                disabled={isExporting !== null}
                onClick={() => void handleExport('csv')}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-sky-400" />
                <span>{isExporting === 'csv' ? '...' : 'CSV'}</span>
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                Print
              </button>
            </>
          )}
        </div>
      </form>

      {exportError && (
        <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-800/60 text-rose-200 flex items-center gap-2 print:hidden">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{exportError}</span>
        </div>
      )}

      {/* Loading State */}
      {isLoading && (
        <div className="p-8 rounded-xl bg-slate-900/50 border border-slate-800 text-center text-slate-400">
          Loading employee account statement...
        </div>
      )}

      {/* Error / Unlinked Employee Ledger State */}
      {!isLoading && errorMessage && (
        <div
          className={`p-4 rounded-xl border flex items-start gap-3 ${
            errorCode === 'EMPLOYEE_LEDGER_NOT_LINKED'
              ? 'bg-amber-950/30 border-amber-800/60 text-amber-200'
              : 'bg-rose-950/40 border-rose-800/60 text-rose-200'
          }`}
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-semibold">
              {errorCode === 'EMPLOYEE_LEDGER_NOT_LINKED'
                ? 'Employee Main Ledger Not Linked'
                : 'Unable to Load Account Statement'}
            </div>
            <p className="text-[11px] opacity-90">{errorMessage}</p>
          </div>
        </div>
      )}

      {/* Statement Content */}
      {!isLoading && !errorMessage && statement && (
        <div className="space-y-5">
          {/* Header Metadata */}
          <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="space-y-1">
              {companyName && (
                <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
                  {companyName}
                </div>
              )}
              <div className="flex items-center gap-2 text-sm font-bold text-white">
                <BookOpen className="w-4 h-4 text-indigo-400" />
                <span>
                  {statement.employee.fullName} ({statement.employee.employeeCode})
                </span>
              </div>
              <div className="text-[11px] text-slate-400">
                Main Ledger:{' '}
                <span className="text-slate-200 font-medium">{statement.ledger.name}</span>
                {statement.ledger.code ? (
                  <span className="font-mono text-indigo-300 ml-1.5">[{statement.ledger.code}]</span>
                ) : null}
                {' · '}Group: <span className="text-slate-300">{statement.ledger.groupName}</span>
                {' · '}Type: <span className="text-slate-300">{statement.ledger.rootType}</span>
              </div>
            </div>

            <div className="text-right space-y-1">
              <div className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 font-mono tabular-nums">
                <Calendar className="w-3.5 h-3.5 text-slate-400" />
                <span>
                  {statement.fromDate} → {statement.toDate}
                </span>
              </div>
              <div className="text-[11px] text-slate-500">
                {statement.transactionCount}{' '}
                {statement.transactionCount === 1 ? 'posted entry' : 'posted entries'} · Currency:{' '}
                {displayCurrency}
              </div>
            </div>
          </div>

          {/* 4 Summary KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1">
              <div className="text-[10px] uppercase font-semibold text-slate-400">
                Opening Balance
              </div>
              <div className="text-base font-bold font-mono tabular-nums text-slate-100">
                {formatMoney(statement.openingBalance, displayCurrency, {
                  decimals: roundingPrecision,
                })}
              </div>
              <div className="text-[11px] text-slate-400">
                {formatBalanceTypeLabel(statement.openingBalanceType, statement.ledger.rootType)}
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1">
              <div className="text-[10px] uppercase font-semibold text-slate-400">
                Total Credits (Accrued)
              </div>
              <div className="text-base font-bold font-mono tabular-nums text-indigo-300">
                {formatMoney(statement.totalCredit, displayCurrency, {
                  decimals: roundingPrecision,
                })}
              </div>
              <div className="text-[11px] text-slate-500">
                Salaries &amp; payables posted to ledger
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800 space-y-1">
              <div className="text-[10px] uppercase font-semibold text-slate-400">
                Total Debits (Settled)
              </div>
              <div className="text-base font-bold font-mono tabular-nums text-emerald-300">
                {formatMoney(statement.totalDebit, displayCurrency, {
                  decimals: roundingPrecision,
                })}
              </div>
              <div className="text-[11px] text-slate-500">
                Payments, settlements &amp; recoveries
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-indigo-950/25 border border-indigo-800/50 space-y-1">
              <div className="text-[10px] uppercase font-semibold text-indigo-300">
                Closing Balance
              </div>
              <div className="text-base font-bold font-mono tabular-nums text-white">
                {formatMoney(statement.closingBalance, displayCurrency, {
                  decimals: roundingPrecision,
                })}
              </div>
              <div
                className={`text-[11px] font-medium ${
                  statement.closingBalanceType === 'CREDIT'
                    ? 'text-indigo-300'
                    : 'text-amber-300'
                }`}
              >
                {formatBalanceTypeLabel(statement.closingBalanceType, statement.ledger.rootType)}
              </div>
            </div>
          </div>

          {/* Statement Ledger Table */}
          <div className="border border-slate-800 rounded-xl overflow-hidden bg-slate-950/40">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-slate-300">
                <thead className="bg-slate-800/80 text-slate-400 uppercase text-[10px] font-semibold">
                  <tr>
                    <th className="py-2.5 px-3 whitespace-nowrap">Date</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Voucher #</th>
                    <th className="py-2.5 px-3 whitespace-nowrap">Source</th>
                    <th className="py-2.5 px-3">Narration / Reference</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Debit</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Credit</th>
                    <th className="py-2.5 px-3 text-right whitespace-nowrap">Running Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {/* Opening Balance Row */}
                  <tr className="bg-slate-900/70 font-medium text-slate-200">
                    <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                      {statement.fromDate}
                    </td>
                    <td className="py-2.5 px-3 text-slate-500">—</td>
                    <td className="py-2.5 px-3 text-slate-400">Opening Balance</td>
                    <td className="py-2.5 px-3 text-slate-400">
                      Balance brought forward prior to {statement.fromDate}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                      —
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                      —
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap text-slate-100">
                      {formatMoney(statement.openingBalance, displayCurrency, {
                        decimals: roundingPrecision,
                      })}{' '}
                      <span className="text-[10px] text-slate-400">
                        {statement.openingBalanceType === 'CREDIT' ? 'CR' : 'DR'}
                      </span>
                    </td>
                  </tr>

                  {statement.lines.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 px-4 text-center text-slate-500">
                        No posted transactions recorded on this Employee Main Ledger within{' '}
                        {statement.fromDate} to {statement.toDate}.
                      </td>
                    </tr>
                  ) : (
                    statement.lines.map((line) => {
                      const hasDebit = Number(line.debit) > 0;
                      const hasCredit = Number(line.credit) > 0;
                      return (
                        <tr
                          key={line.lineId}
                          className={`hover:bg-slate-800/30 transition ${
                            line.isReversedOriginal ? 'opacity-75' : ''
                          }`}
                        >
                          <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap text-slate-200">
                            {line.entryDate}
                          </td>
                          <td className="py-2.5 px-3 font-mono whitespace-nowrap text-indigo-300">
                            {line.voucherNumber}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <div className={`font-medium ${getSourceStyle(line.sourceType)}`}>
                              {line.sourceLabel}
                            </div>
                            {line.isReversedOriginal && (
                              <div className="text-[10px] text-amber-400 flex items-center gap-1 mt-0.5">
                                <RotateCcw className="w-3 h-3" /> Reversed
                              </div>
                            )}
                            {line.isReversalEntry && (
                              <div className="text-[10px] text-amber-300 flex items-center gap-1 mt-0.5">
                                <RotateCcw className="w-3 h-3" /> Compensating Entry
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 max-w-md">
                            <div className="text-slate-200">{line.narration}</div>
                            {line.reference && (
                              <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                                Ref: {line.reference}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap text-emerald-300">
                            {hasDebit
                              ? formatMoney(line.debit, displayCurrency, {
                                  decimals: roundingPrecision,
                                })
                              : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap text-indigo-300">
                            {hasCredit
                              ? formatMoney(line.credit, displayCurrency, {
                                  decimals: roundingPrecision,
                                })
                              : '—'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap font-semibold text-white">
                            {formatMoney(line.runningBalance, displayCurrency, {
                              decimals: roundingPrecision,
                            })}{' '}
                            <span
                              className={`text-[10px] font-normal ${
                                line.runningBalanceType === 'CREDIT'
                                  ? 'text-indigo-300'
                                  : 'text-amber-300'
                              }`}
                            >
                              {line.runningBalanceType === 'CREDIT' ? 'CR' : 'DR'}
                            </span>
                          </td>
                        </tr>
                      );
                    })
                  )}

                  {/* Period Totals & Closing Balance Footer Row */}
                  <tr className="bg-slate-900/90 font-bold text-white border-t border-slate-700">
                    <td colSpan={4} className="py-3 px-3 text-right uppercase text-[10px] tracking-wider text-slate-400">
                      Period Totals &amp; Closing Balance ({statement.toDate})
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap text-emerald-300">
                      {formatMoney(statement.totalDebit, displayCurrency, {
                        decimals: roundingPrecision,
                      })}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap text-indigo-300">
                      {formatMoney(statement.totalCredit, displayCurrency, {
                        decimals: roundingPrecision,
                      })}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap text-white">
                      {formatMoney(statement.closingBalance, displayCurrency, {
                        decimals: roundingPrecision,
                      })}{' '}
                      <span
                        className={`text-[10px] ${
                          statement.closingBalanceType === 'CREDIT'
                            ? 'text-indigo-300'
                            : 'text-amber-300'
                        }`}
                      >
                        {statement.closingBalanceType === 'CREDIT' ? 'CR' : 'DR'}
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
