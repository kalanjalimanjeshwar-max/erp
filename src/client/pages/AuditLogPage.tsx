import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldAlert,
  AlertCircle,
  RefreshCw,
  Search,
  Clock,
  Download,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import {
  AuditLogData,
  AuditSeverity,
  CompanyProfile,
  ReportExportFormat,
} from '../../shared/types.ts';
import {
  formatDateTimeInTimezone,
  formatUtcTimestamp,
  getEffectiveTimeZone,
  getTimezoneShortName,
} from '../../shared/timezone.ts';

interface AuditLogPageProps {
  companyProfile?: CompanyProfile | null;
}

const PAGE_SIZE = 50;

export const AuditLogPage: React.FC<AuditLogPageProps> = ({ companyProfile }) => {
  const [logs, setLogs] = useState<AuditLogData[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isExporting, setIsExporting] = useState<ReportExportFormat | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Filters
  const [entityFilter, setEntityFilter] = useState('');
  const [actionFilter, setActionFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState<AuditSeverity | ''>('');
  const [correlationIdFilter, setCorrelationIdFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const tzAbbr = getTimezoneShortName(timezone);

  const fetchLogs = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await api.queryAuditLogs({
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
        entity: entityFilter.trim() || undefined,
        action: actionFilter.trim() || undefined,
        severity: severityFilter || undefined,
        correlationId: correlationIdFilter.trim() || undefined,
        limit: PAGE_SIZE,
        offset,
      });
      setLogs(data.logs);
      setTotalCount(data.totalCount);
      setHasMore(data.hasMore);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage('Failed to load audit trail.');
      }
    } finally {
      setIsLoading(false);
    }
  }, [fromDate, toDate, entityFilter, actionFilter, severityFilter, correlationIdFilter, offset]);

  useEffect(() => {
    void fetchLogs();
  }, [fetchLogs]);

  const handleResetFilters = () => {
    setFromDate('');
    setToDate('');
    setEntityFilter('');
    setActionFilter('');
    setSeverityFilter('');
    setCorrelationIdFilter('');
    setOffset(0);
  };

  const handleExport = async (format: ReportExportFormat) => {
    setIsExporting(format);
    setErrorMessage(null);
    try {
      const { blob, fileName } = await api.downloadReportExport('audit-trail', {
        format,
        fromDate: fromDate || undefined,
        toDate: toDate || undefined,
        entity: entityFilter.trim() || undefined,
        action: actionFilter.trim() || undefined,
        severity: severityFilter || undefined,
        correlationId: correlationIdFilter.trim() || undefined,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || `audit-trail.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError ? err.message : `Failed to export audit trail as ${format.toUpperCase()}.`
      );
    } finally {
      setIsExporting(null);
    }
  };

  const rangeStart = totalCount === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + logs.length, totalCount);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <ShieldAlert className="w-6 h-6 text-indigo-400" />
            Security &amp; Administrative Audit Trail
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Tamper-evident system activity logs scoped to your tenant. Displaying timestamps in{' '}
            <span className="font-mono text-indigo-300">
              {timezone} ({tzAbbr})
            </span>{' '}
            with original UTC preserved for audit traceability.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <button
            type="button"
            disabled={isExporting !== null}
            onClick={() => void handleExport('pdf')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition cursor-pointer border border-slate-700 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-rose-400" />
            <span>{isExporting === 'pdf' ? 'Exporting...' : 'PDF'}</span>
          </button>
          <button
            type="button"
            disabled={isExporting !== null}
            onClick={() => void handleExport('xlsx')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition cursor-pointer border border-slate-700 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-emerald-400" />
            <span>{isExporting === 'xlsx' ? 'Exporting...' : 'XLSX'}</span>
          </button>
          <button
            type="button"
            disabled={isExporting !== null}
            onClick={() => void handleExport('csv')}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition cursor-pointer border border-slate-700 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-sky-400" />
            <span>{isExporting === 'csv' ? 'Exporting...' : 'CSV'}</span>
          </button>
          <button
            type="button"
            onClick={() => void fetchLogs()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium transition cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-xl p-3.5 text-xs text-red-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Enhanced Filters */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2" />
            <input
              type="text"
              aria-label="Filter by entity"
              value={entityFilter}
              onChange={(e) => {
                setEntityFilter(e.target.value);
                setOffset(0);
              }}
              placeholder="Entity (e.g. FiscalPeriod, JournalEntry)..."
              className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-3 py-1.5 text-slate-100 placeholder-slate-400 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <input
            type="text"
            aria-label="Filter by action"
            value={actionFilter}
            onChange={(e) => {
              setActionFilter(e.target.value);
              setOffset(0);
            }}
            placeholder="Action (e.g. PERIOD_REOPENED, POST)..."
            className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-slate-100 placeholder-slate-400 focus:outline-none focus:border-indigo-500"
          />

          <select
            aria-label="Filter by severity"
            value={severityFilter}
            onChange={(e) => {
              setSeverityFilter(e.target.value as AuditSeverity | '');
              setOffset(0);
            }}
            className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-slate-100 focus:outline-none focus:border-indigo-500"
          >
            <option value="">All Severities</option>
            <option value="INFO">INFO</option>
            <option value="WARN">WARN</option>
            <option value="CRITICAL">CRITICAL</option>
          </select>

          <div className="flex items-center gap-2">
            <span className="text-slate-400 shrink-0">From:</span>
            <input
              type="date"
              aria-label="Audit from date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setOffset(0);
              }}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="flex items-center gap-2">
            <span className="text-slate-400 shrink-0">To:</span>
            <input
              type="date"
              aria-label="Audit to date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setOffset(0);
              }}
              className="w-full bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              aria-label="Filter by correlation ID"
              value={correlationIdFilter}
              onChange={(e) => {
                setCorrelationIdFilter(e.target.value);
                setOffset(0);
              }}
              placeholder="Correlation ID..."
              className="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-1.5 text-slate-100 placeholder-slate-400 focus:outline-none focus:border-indigo-500 font-mono"
            />
            <button
              type="button"
              onClick={handleResetFilters}
              className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg border border-slate-700 cursor-pointer shrink-0"
            >
              Reset
            </button>
          </div>
        </div>
      </div>

      {/* Audit Log Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-950/60 border-b border-slate-800 text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
                <th className="px-5 py-3">
                  Timestamp ({timezone}{tzAbbr !== timezone ? ` / ${tzAbbr}` : ''})
                </th>
                <th className="px-4 py-3">Action</th>
                <th className="px-4 py-3">Entity &amp; Target ID</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Correlation ID</th>
                <th className="px-4 py-3">Severity</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-slate-300 font-mono text-[11px]">
              {logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="text-center py-8 text-slate-400 font-sans">
                    {isLoading ? 'Loading audit events...' : 'No audit records found.'}
                  </td>
                </tr>
              ) : (
                logs.map((log) => {
                  const localTs = formatDateTimeInTimezone(log.createdAt, timezone, {
                    includeSeconds: true,
                    includeZoneAbbr: true,
                  });
                  const utcTs = formatUtcTimestamp(log.createdAt);

                  return (
                    <tr key={log.id} className="hover:bg-slate-800/40 transition">
                      <td
                        className="px-5 py-3 text-slate-200 whitespace-nowrap"
                        title={`Original UTC Timestamp: ${utcTs}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                          <span>{localTs}</span>
                        </div>
                        <div className="text-[10px] text-slate-500 pl-5">UTC: {utcTs}</div>
                      </td>

                      <td className="px-4 py-3 font-semibold text-slate-100">{log.action}</td>

                      <td className="px-4 py-3 text-slate-300">
                        <span className="text-indigo-400 font-medium">{log.entity}</span>
                        {log.entityId && (
                          <span className="text-slate-400 text-[10px] block truncate max-w-[120px]">
                            {log.entityId}
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 font-sans text-xs">
                        {log.user ? (
                          <div>
                            <div className="text-slate-200 font-medium">{log.user.fullName}</div>
                            <div className="text-slate-400 text-[10px]">{log.user.email}</div>
                          </div>
                        ) : (
                          <span className="text-slate-400 italic font-mono text-[10px]">
                            System / Anonymous
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-slate-400 text-[10px] truncate max-w-[140px]">
                        {log.correlationId || 'N/A'}
                      </td>

                      <td className="px-4 py-3">
                        <span
                          className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold ${
                            log.severity === 'CRITICAL'
                              ? 'bg-red-950/80 text-red-300 border border-red-800/50'
                              : log.severity === 'WARN'
                              ? 'bg-amber-950/80 text-amber-300 border border-amber-800/50'
                              : 'bg-slate-800 text-slate-300 border border-slate-700'
                          }`}
                        >
                          {log.severity}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="px-5 py-3 bg-slate-950/60 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
          <div className="font-mono">
            Showing {rangeStart}–{rangeEnd} of {totalCount} audit events
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={offset === 0 || isLoading}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 cursor-pointer disabled:opacity-40"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              <span>Previous</span>
            </button>
            <button
              type="button"
              disabled={!hasMore || isLoading}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 cursor-pointer disabled:opacity-40"
            >
              <span>Next</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
