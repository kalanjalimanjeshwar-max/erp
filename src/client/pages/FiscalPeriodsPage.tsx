import React, { useState, useEffect, useCallback } from 'react';
import {
  CalendarCheck,
  Lock,
  Unlock,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Plus,
  CalendarPlus,
  X,
  ShieldAlert,
  Eye,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import {
  AuthUser,
  CompanyProfile,
  FiscalPeriodBlockerSummary,
  FiscalPeriodItem,
} from '../../shared/types.ts';
import { resolveCompanyDefaultYearMonth } from '../../shared/timezone.ts';

interface FiscalPeriodsPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
}

export const FiscalPeriodsPage: React.FC<FiscalPeriodsPageProps> = ({
  currentUser,
  companyProfile,
}) => {
  const isPreview = Boolean(currentUser?.isPreview);
  const isSuperAdmin = currentUser?.role === 'SUPER_ADMIN';
  const canCreateFiscalPeriod =
    isSuperAdmin ||
    (currentUser?.effectivePermissions?.FISCAL_PERIOD?.CREATE !== undefined
      ? Boolean(currentUser.effectivePermissions.FISCAL_PERIOD.CREATE)
      : currentUser?.role === 'ADMIN');
  const canApproveFiscalPeriod =
    isSuperAdmin ||
    (currentUser?.effectivePermissions?.FISCAL_PERIOD?.APPROVE !== undefined
      ? Boolean(currentUser.effectivePermissions.FISCAL_PERIOD.APPROVE)
      : currentUser?.role === 'ADMIN');

  const defaultYearMonth = resolveCompanyDefaultYearMonth(companyProfile?.timezone);

  const [periods, setPeriods] = useState<FiscalPeriodItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  // Create single period modal
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [periodName, setPeriodName] = useState('');
  const [fiscalYear, setFiscalYear] = useState(String(defaultYearMonth.year));
  const [periodNumber, setPeriodNumber] = useState('1');
  const [startDate, setStartDate] = useState(`${defaultYearMonth.year}-01-01`);
  const [endDate, setEndDate] = useState(`${defaultYearMonth.year}-01-31`);
  const [isSubmittingCreate, setIsSubmittingCreate] = useState(false);

  // Generate fiscal year modal
  const [isGenerateModalOpen, setIsGenerateModalOpen] = useState(false);
  const [genFiscalYear, setGenFiscalYear] = useState(String(defaultYearMonth.year));
  const [genStartMonth, setGenStartMonth] = useState('1');
  const [isGenerating, setIsGenerating] = useState(false);

  // Blocker inspection panel
  const [inspectingPeriod, setInspectingPeriod] = useState<FiscalPeriodItem | null>(null);
  const [blockers, setBlockers] = useState<FiscalPeriodBlockerSummary | null>(null);
  const [isLoadingBlockers, setIsLoadingBlockers] = useState(false);

  // Lifecycle transition confirmation modal (close / reopen / lock)
  const [actionModal, setActionModal] = useState<{
    action: 'close' | 'reopen' | 'lock';
    period: FiscalPeriodItem;
  } | null>(null);
  const [actionReason, setActionReason] = useState('');
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadPeriods = useCallback(async () => {
    if (isPreview) {
      setPeriods([]);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const data = await api.getFiscalPeriods();
      setPeriods(data);
    } catch (err: unknown) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Failed to load fiscal periods.');
    } finally {
      setIsLoading(false);
    }
  }, [isPreview]);

  useEffect(() => {
    void loadPeriods();
  }, [loadPeriods]);

  const handleInspectBlockers = async (period: FiscalPeriodItem) => {
    setInspectingPeriod(period);
    setBlockers(null);
    setIsLoadingBlockers(true);
    setErrorMessage(null);
    try {
      const summary = await api.getFiscalPeriodBlockers(period.id);
      setBlockers(summary);
    } catch (err: unknown) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Failed to check period blockers.');
    } finally {
      setIsLoadingBlockers(false);
    }
  };

  const handleCreatePeriod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!periodName.trim()) {
      setErrorMessage('Period name is required.');
      return;
    }
    setIsSubmittingCreate(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const created = await api.createFiscalPeriod({
        periodName: periodName.trim(),
        fiscalYear: Number(fiscalYear),
        periodNumber: Number(periodNumber),
        startDate,
        endDate,
      });
      setSuccessMessage(`Fiscal period "${created.periodName}" created.`);
      setIsCreateModalOpen(false);
      setPeriodName('');
      await loadPeriods();
    } catch (err: unknown) {
      setErrorMessage(err instanceof ApiError ? err.message : 'Failed to create fiscal period.');
    } finally {
      setIsSubmittingCreate(false);
    }
  };

  const handleGenerateYear = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsGenerating(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const created = await api.generateFiscalYearPeriods({
        fiscalYear: Number(genFiscalYear),
        startMonth: Number(genStartMonth),
      });
      setSuccessMessage(
        `Generated ${created.length} monthly fiscal periods for FY ${genFiscalYear}.`
      );
      setIsGenerateModalOpen(false);
      await loadPeriods();
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof ApiError ? err.message : 'Failed to generate fiscal year periods.'
      );
    } finally {
      setIsGenerating(false);
    }
  };

  const openActionModal = (action: 'close' | 'reopen' | 'lock', period: FiscalPeriodItem) => {
    setActionModal({ action, period });
    setActionReason('');
    setActionError(null);
  };

  const handleConfirmAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionModal) return;

    const trimmedReason = actionReason.trim();
    if (actionModal.action === 'reopen' && trimmedReason.length < 5) {
      setActionError('A reopen reason of at least 5 characters is required for audit compliance.');
      return;
    }

    setIsTransitioning(true);
    setActionError(null);
    setErrorMessage(null);
    setSuccessMessage(null);

    try {
      const { action, period } = actionModal;
      if (action === 'close') {
        await api.closeFiscalPeriod(period.id, trimmedReason || undefined);
        setSuccessMessage(`Fiscal period "${period.periodName}" closed.`);
      } else if (action === 'reopen') {
        await api.reopenFiscalPeriod(period.id, trimmedReason);
        setSuccessMessage(
          `Fiscal period "${period.periodName}" reopened and recorded in CRITICAL audit trail.`
        );
      } else {
        await api.lockFiscalPeriod(period.id, trimmedReason || undefined);
        setSuccessMessage(
          `Fiscal period "${period.periodName}" permanently locked. No further postings or reopening allowed.`
        );
      }
      setActionModal(null);
      setActionReason('');
      await loadPeriods();
      if (inspectingPeriod?.id === period.id) {
        setInspectingPeriod(null);
        setBlockers(null);
      }
    } catch (err: unknown) {
      setActionError(
        err instanceof ApiError ? err.message : 'Failed to update fiscal period status.'
      );
    } finally {
      setIsTransitioning(false);
    }
  };

  const renderStatusBadge = (status: FiscalPeriodItem['status']) => {
    if (status === 'OPEN') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-950/70 text-emerald-300 border border-emerald-800/60">
          <CheckCircle2 className="w-3 h-3" /> OPEN
        </span>
      );
    }
    if (status === 'CLOSED') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-950/70 text-amber-300 border border-amber-800/60">
          <Unlock className="w-3 h-3" /> CLOSED
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-rose-950/70 text-rose-300 border border-rose-800/60">
        <Lock className="w-3 h-3" /> LOCKED (Permanent)
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2">
            <CalendarCheck className="w-6 h-6 text-indigo-400" />
            Fiscal Periods &amp; Accounting Cutoff Controls
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Manage OPEN → CLOSED → LOCKED accounting periods. Closing verifies zero draft journals or unposted payment vouchers in the period; locking is permanent.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadPeriods()}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold transition cursor-pointer border border-slate-700"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-indigo-400 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          {canCreateFiscalPeriod && !isPreview && (
            <>
              <button
                type="button"
                onClick={() => setIsGenerateModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded-xl text-xs font-semibold transition cursor-pointer border border-indigo-700/50"
              >
                <CalendarPlus className="w-4 h-4" />
                <span>Generate Fiscal Year</span>
              </button>

              <button
                type="button"
                onClick={() => setIsCreateModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold shadow-md transition cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>New Period</span>
              </button>
            </>
          )}
        </div>
      </div>

      {isPreview && (
        <div className="bg-amber-950/50 border border-amber-800/60 rounded-xl p-4 text-xs text-amber-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Fiscal Period lifecycle controls require a live PostgreSQL session and are disabled in Preview Mode.
          </span>
        </div>
      )}

      {errorMessage && (
        <div className="bg-red-950/60 border border-red-800/60 rounded-xl p-3.5 text-xs text-red-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            className="text-red-400 hover:text-red-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMessage && (
        <div className="bg-emerald-950/60 border border-emerald-800/60 rounded-xl p-3.5 text-xs text-emerald-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setSuccessMessage(null)}
            className="text-emerald-400 hover:text-emerald-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Blocker Inspection Drawer/Panel */}
      {inspectingPeriod && (
        <div className="bg-slate-900 border border-indigo-800/60 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-indigo-400" />
                <span>Close Readiness Check — {inspectingPeriod.periodName}</span>
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Range: {inspectingPeriod.startDate} to {inspectingPeriod.endDate}. Blocks only on DRAFT journal/contra entries or DRAFT/APPROVED payment vouchers in range.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setInspectingPeriod(null);
                setBlockers(null);
              }}
              className="text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {isLoadingBlockers ? (
            <div className="text-xs text-slate-400 py-4 text-center">
              Checking draft journals and payment vouchers...
            </div>
          ) : blockers ? (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800">
                  <div className="text-[10px] uppercase text-slate-400 font-semibold">
                    Draft Journals / Contra Entries
                  </div>
                  <div
                    className={`text-lg font-bold font-mono mt-1 ${
                      blockers.draftJournalCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                    }`}
                  >
                    {blockers.draftJournalCount}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800">
                  <div className="text-[10px] uppercase text-slate-400 font-semibold">
                    Draft / Approved Payment Vouchers
                  </div>
                  <div
                    className={`text-lg font-bold font-mono mt-1 ${
                      blockers.draftOrApprovedPaymentVoucherCount > 0
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }`}
                  >
                    {blockers.draftOrApprovedPaymentVoucherCount}
                  </div>
                </div>
              </div>

              {blockers.draftJournalCount === 0 &&
              blockers.draftOrApprovedPaymentVoucherCount === 0 ? (
                <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-800/50 text-emerald-200 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>No closing blockers found. This fiscal period is ready to close.</span>
                </div>
              ) : (
                <div className="space-y-3">
                  {blockers.sampleDraftJournals.length > 0 && (
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3">
                      <div className="text-[11px] font-semibold text-amber-300 mb-2">
                        Blocking Draft Journals / Contra Entries (Sample)
                      </div>
                      <div className="space-y-1 font-mono text-[11px] text-slate-300">
                        {blockers.sampleDraftJournals.map((j) => (
                          <div key={j.id} className="flex items-center justify-between">
                            <span>{j.voucherNumber}</span>
                            <span className="text-slate-400">{j.entryDate}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {blockers.samplePaymentVouchers.length > 0 && (
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3">
                      <div className="text-[11px] font-semibold text-amber-300 mb-2">
                        Blocking Payment Vouchers (Sample)
                      </div>
                      <div className="space-y-1 font-mono text-[11px] text-slate-300">
                        {blockers.samplePaymentVouchers.map((pv) => (
                          <div key={pv.id} className="flex items-center justify-between">
                            <span>
                              {pv.voucherNumber} ({pv.status})
                            </span>
                            <span className="text-slate-400">{pv.voucherDate}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Fiscal Periods Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-950/60 border-b border-slate-800 text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
                <th className="px-5 py-3">Period</th>
                <th className="px-4 py-3">FY / #</th>
                <th className="px-4 py-3">Date Range</th>
                <th className="px-4 py-3 text-center">Status</th>
                <th className="px-4 py-3">Closed By</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-slate-300">
              {periods.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    {isLoading
                      ? 'Loading fiscal periods...'
                      : 'No fiscal periods defined yet. Use "Generate Fiscal Year" to create 12 monthly periods.'}
                  </td>
                </tr>
              ) : (
                periods.map((period) => (
                  <tr key={period.id} className="hover:bg-slate-800/40 transition">
                    <td className="px-5 py-3 font-semibold text-slate-100">
                      {period.periodName}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-300">
                      FY {period.fiscalYear} · P{period.periodNumber}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-300 whitespace-nowrap">
                      {period.startDate} → {period.endDate}
                    </td>
                    <td className="px-4 py-3 text-center">{renderStatusBadge(period.status)}</td>
                    <td className="px-4 py-3 text-slate-400">
                      {period.closedByUserName ? (
                        <div>
                          <div className="text-slate-200">{period.closedByUserName}</div>
                          {period.closedAt && (
                            <div className="text-[10px] font-mono text-slate-500">
                              {period.closedAt.slice(0, 10)}
                            </div>
                          )}
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                      {period.status === 'OPEN' && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleInspectBlockers(period)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded text-[11px] font-medium border border-slate-700 cursor-pointer"
                          >
                            <Eye className="w-3 h-3" />
                            <span>Check Blockers</span>
                          </button>

                          {canApproveFiscalPeriod && (
                            <button
                              type="button"
                              onClick={() => openActionModal('close', period)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-950/60 hover:bg-amber-900/70 text-amber-200 rounded text-[11px] font-semibold border border-amber-700/60 cursor-pointer"
                            >
                              <Unlock className="w-3 h-3" />
                              <span>Close Period</span>
                            </button>
                          )}
                        </>
                      )}

                      {period.status === 'CLOSED' && (
                        <>
                          {isSuperAdmin && (
                            <button
                              type="button"
                              onClick={() => openActionModal('reopen', period)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-950/60 hover:bg-indigo-900/70 text-indigo-200 rounded text-[11px] font-semibold border border-indigo-700/60 cursor-pointer"
                            >
                              <Unlock className="w-3 h-3" />
                              <span>Reopen</span>
                            </button>
                          )}

                          {canApproveFiscalPeriod && (
                            <button
                              type="button"
                              onClick={() => openActionModal('lock', period)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-rose-950/60 hover:bg-rose-900/70 text-rose-200 rounded text-[11px] font-semibold border border-rose-700/60 cursor-pointer"
                            >
                              <Lock className="w-3 h-3" />
                              <span>Lock Permanently</span>
                            </button>
                          )}
                        </>
                      )}

                      {period.status === 'LOCKED' && (
                        <span className="text-[11px] text-slate-500 italic">
                          Immutable
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create Period Modal */}
      {isCreateModalOpen && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-base font-semibold text-slate-100 flex items-center gap-2">
                <Plus className="w-5 h-5 text-indigo-400" />
                Create Fiscal Period
              </h3>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreatePeriod} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-medium text-slate-300 mb-1">Period Name *</label>
                <input
                  type="text"
                  required
                  value={periodName}
                  onChange={(e) => setPeriodName(e.target.value)}
                  placeholder="e.g. FY2026 - Jan 2026"
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Fiscal Year *</label>
                  <input
                    type="number"
                    required
                    min={1900}
                    max={2200}
                    value={fiscalYear}
                    onChange={(e) => setFiscalYear(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Period # *</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={13}
                    value={periodNumber}
                    onChange={(e) => setPeriodNumber(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Start Date *</label>
                  <input
                    type="date"
                    required
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">End Date *</label>
                  <input
                    type="date"
                    required
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setIsCreateModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingCreate}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold cursor-pointer disabled:opacity-50"
                >
                  {isSubmittingCreate ? 'Creating...' : 'Create Period'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Generate Fiscal Year Modal */}
      {isGenerateModalOpen && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-base font-semibold text-slate-100 flex items-center gap-2">
                <CalendarPlus className="w-5 h-5 text-indigo-400" />
                Generate 12 Monthly Fiscal Periods
              </h3>
              <button
                type="button"
                onClick={() => setIsGenerateModalOpen(false)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleGenerateYear} className="space-y-3.5 text-xs">
              <p className="text-slate-400">
                Automatically generates 12 non-overlapping monthly periods starting from the selected fiscal year start month.
              </p>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Fiscal Year *</label>
                  <input
                    type="number"
                    required
                    min={1900}
                    max={2200}
                    value={genFiscalYear}
                    onChange={(e) => setGenFiscalYear(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-300 mb-1">Start Month (1–12)</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={12}
                    value={genStartMonth}
                    onChange={(e) => setGenStartMonth(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setIsGenerateModalOpen(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isGenerating}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold cursor-pointer disabled:opacity-50"
                >
                  {isGenerating ? 'Generating...' : 'Generate 12 Periods'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Close / Reopen / Lock Confirmation Modal */}
      {actionModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="text-base font-semibold text-slate-100 flex items-center gap-2">
                {actionModal.action === 'lock' ? (
                  <Lock className="w-5 h-5 text-rose-400" />
                ) : (
                  <Unlock className="w-5 h-5 text-amber-400" />
                )}
                <span>
                  {actionModal.action === 'close'
                    ? `Close Period: ${actionModal.period.periodName}`
                    : actionModal.action === 'reopen'
                    ? `Reopen Period: ${actionModal.period.periodName}`
                    : `Permanently Lock: ${actionModal.period.periodName}`}
                </span>
              </h3>
              <button
                type="button"
                onClick={() => setActionModal(null)}
                className="text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmAction} className="space-y-3.5 text-xs">
              {actionModal.action === 'lock' && (
                <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-800/70 text-rose-200">
                  <strong>Permanent Action:</strong> Once locked, a fiscal period cannot be reopened even by a Super Admin, and no journal postings or reversals can target dates in {actionModal.period.startDate} to {actionModal.period.endDate}.
                </div>
              )}

              {actionModal.action === 'reopen' && (
                <div className="p-3 rounded-lg bg-amber-950/60 border border-amber-800/70 text-amber-200">
                  Reopening a closed fiscal period is a Super Admin override and will be logged as a <strong>CRITICAL</strong> audit event.
                </div>
              )}

              {actionError && (
                <div className="p-3 rounded-lg bg-red-950/70 border border-red-800/70 text-red-200 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{actionError}</span>
                </div>
              )}

              <div>
                <label className="block font-medium text-slate-300 mb-1">
                  {actionModal.action === 'reopen' ? 'Audit Reason (min 5 characters) *' : 'Notes / Reason (Optional)'}
                </label>
                <textarea
                  rows={3}
                  required={actionModal.action === 'reopen'}
                  value={actionReason}
                  onChange={(e) => setActionReason(e.target.value)}
                  placeholder={
                    actionModal.action === 'reopen'
                      ? 'Provide justification for reopening this closed period...'
                      : 'Optional notes for audit log...'
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setActionModal(null)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isTransitioning}
                  className={`px-4 py-2 text-white rounded-lg font-semibold cursor-pointer disabled:opacity-50 ${
                    actionModal.action === 'lock'
                      ? 'bg-rose-600 hover:bg-rose-500'
                      : actionModal.action === 'reopen'
                      ? 'bg-indigo-600 hover:bg-indigo-500'
                      : 'bg-amber-600 hover:bg-amber-500'
                  }`}
                >
                  {isTransitioning
                    ? 'Processing...'
                    : actionModal.action === 'close'
                    ? 'Confirm Close'
                    : actionModal.action === 'reopen'
                    ? 'Confirm Reopen'
                    : 'Confirm Permanent Lock'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
