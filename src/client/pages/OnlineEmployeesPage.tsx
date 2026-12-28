import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  UserCheck,
  Phone,
  Building2,
  Fingerprint,
  Clock,
  RefreshCw,
  Search,
  Filter,
  AlertTriangle,
  LogIn,
  LogOut,
  FlaskConical,
  RotateCcw,
} from 'lucide-react';
import { ApiError } from '../services/api.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import { EmptyState } from '../components/common/EmptyState.tsx';
import { AccessDenied } from '../components/common/AccessDenied.tsx';
import {
  AuthUser,
  CompanyBranchItem,
  CompanyProfile,
  OnlineEmployeeItem,
} from '../../shared/types.ts';
import {
  formatDateInTimezone,
  formatDateTimeInTimezone,
  formatTimeInTimezone,
  formatUtcTimestamp,
  getEffectiveTimeZone,
} from '../../shared/timezone.ts';
import {
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
  isSafeImageSrc,
  sanitizeTelHref,
} from '../utils/authSessionState.ts';
import {
  fetchLiveOnlineEmployees,
  getMultiBranchPreviewSnapshot,
  resetMultiBranchPreviewSandbox,
  simulatePreviewBiometricPunch,
  subscribeMultiBranchPreview,
} from '../services/multiBranchBiometricData.ts';

export const ONLINE_EMPLOYEES_POLL_INTERVAL_MS = 15_000;

interface OnlineEmployeesPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onNavigate?: (tab: string) => void;
}

function getInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function formatElapsedSince(iso: string): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '—';
  const diffMins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  const hours = Math.floor(diffMins / 60);
  const mins = diffMins % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

interface EmployeeAvatarProps {
  fullName: string;
  photoUrl: string | null | undefined;
}

const EmployeeAvatar: React.FC<EmployeeAvatarProps> = ({ fullName, photoUrl }) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [photoUrl]);

  const showImage = Boolean(photoUrl && isSafeImageSrc(photoUrl) && !imgFailed);

  if (showImage && photoUrl) {
    return (
      <img
        src={photoUrl}
        alt={`${fullName} profile`}
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
        className="w-11 h-11 rounded-xl object-cover border border-slate-700/80 bg-slate-800 shrink-0"
      />
    );
  }

  return (
    <div
      aria-label={`${fullName} initials`}
      className="w-11 h-11 rounded-xl bg-indigo-950/70 border border-indigo-800/70 flex items-center justify-center text-xs font-bold text-indigo-300 shrink-0 select-none"
    >
      {getInitials(fullName)}
    </div>
  );
};

export const OnlineEmployeesPage: React.FC<OnlineEmployeesPageProps> = ({
  currentUser,
  companyProfile,
  onNavigate,
}) => {
  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const isAuthorized = canViewOnlineEmployees(currentUser);
  const isPreviewSession = Boolean(currentUser.isPreview);

  // Explicit sandbox preview: active strictly in Preview Mode sessions (never exposed in live production DB sessions)
  const [usePreviewSandbox, setUsePreviewSandbox] = useState<boolean>(isPreviewSession);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState<boolean>(true);
  const [selectedBranchId, setSelectedBranchId] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [branches, setBranches] = useState<CompanyBranchItem[]>([]);
  const [onlineEmployees, setOnlineEmployees] = useState<OnlineEmployeeItem[]>([]);
  const [offlineSandboxRoster, setOfflineSandboxRoster] = useState<
    Array<{ employeeId: string; employeeCode: string; fullName: string; branchName: string; deviceId: string }>
  >([]);
  const [selectedPunchInEmployeeId, setSelectedPunchInEmployeeId] = useState<string>('');
  const [lastUpdatedIso, setLastUpdatedIso] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const requestSeqRef = useRef<number>(0);
  const inFlightPollRef = useRef<boolean>(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setUsePreviewSandbox(isPreviewSession);
    setSelectedBranchId('ALL');
  }, [isPreviewSession, currentUser.companyId]);

  const loadSnapshot = useCallback(
    async (options?: { silent?: boolean }) => {
      if (!isAuthorized) return;
      const silent = options?.silent === true;
      if (silent && inFlightPollRef.current) {
        return;
      }

      const seq = ++requestSeqRef.current;
      inFlightPollRef.current = true;

      if (!silent) {
        setIsLoading(true);
        setErrorMessage(null);
      }

      try {
        if (isPreviewSession && usePreviewSandbox) {
          const snap = getMultiBranchPreviewSnapshot(currentUser.companyId, timezone);
          if (!isMountedRef.current || seq !== requestSeqRef.current) return;
          setBranches(snap.branches);
          setOnlineEmployees(snap.onlineEmployees);
          setOfflineSandboxRoster(snap.offlinePreviewEmployees);
          setSelectedPunchInEmployeeId((prev) =>
            snap.offlinePreviewEmployees.some((e) => e.employeeId === prev)
              ? prev
              : snap.offlinePreviewEmployees[0]?.employeeId || ''
          );
          setLastUpdatedIso(snap.loadedAtIso);
          setErrorMessage(null);
        } else {
          const snap = await fetchLiveOnlineEmployees({
            companyId: currentUser.companyId,
          });
          if (!isMountedRef.current || seq !== requestSeqRef.current) return;
          setBranches(snap.branches);
          setOnlineEmployees(snap.onlineEmployees);
          setOfflineSandboxRoster([]);
          setLastUpdatedIso(snap.loadedAtIso);
          setErrorMessage(null);
        }
      } catch (err: unknown) {
        if (!isMountedRef.current || seq !== requestSeqRef.current) return;
        const msg =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
            ? err.message
            : 'Unable to load biometric presence records.';
        setErrorMessage(msg);
      } finally {
        if (seq === requestSeqRef.current) {
          inFlightPollRef.current = false;
        }
        if (isMountedRef.current && !silent && seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [isAuthorized, isPreviewSession, usePreviewSandbox, currentUser.companyId, timezone]
  );

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  // Immediate reactive updates when preview sandbox receives biometric check-in / check-out
  useEffect(() => {
    if (!(isPreviewSession && usePreviewSandbox)) return;
    return subscribeMultiBranchPreview(() => {
      void loadSnapshot({ silent: true });
    });
  }, [isPreviewSession, usePreviewSandbox, loadSnapshot]);

  // Auto-refresh polling for newly synced biometric punches
  useEffect(() => {
    if (!autoRefreshEnabled || !isAuthorized) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void loadSnapshot({ silent: true });
    }, ONLINE_EMPLOYEES_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [autoRefreshEnabled, isAuthorized, loadSnapshot]);

  // Company-level isolation guard + branch + text filters
  const visibleEmployees = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return onlineEmployees.filter((emp) => {
      if (emp.companyId !== currentUser.companyId) return false;
      if (emp.source !== 'BIOMETRIC') return false;
      if (selectedBranchId !== 'ALL' && emp.branchId !== selectedBranchId) return false;
      if (!query) return true;
      return (
        emp.fullName.toLowerCase().includes(query) ||
        emp.employeeCode.toLowerCase().includes(query) ||
        emp.branchName.toLowerCase().includes(query) ||
        emp.deviceName.toLowerCase().includes(query) ||
        (emp.phone || '').toLowerCase().includes(query)
      );
    });
  }, [onlineEmployees, currentUser.companyId, selectedBranchId, searchQuery]);

  const validMobileCount = useMemo(
    () => visibleEmployees.filter((e) => Boolean(sanitizeTelHref(e.phone))).length,
    [visibleEmployees]
  );

  const activeBranchesRepresented = useMemo(
    () => new Set(visibleEmployees.map((e) => e.branchId)).size,
    [visibleEmployees]
  );

  if (!isAuthorized) {
    return (
      <AccessDenied
        requiredRole="ADMIN"
        onBackToDashboard={() => onNavigate?.('dashboard')}
      />
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-3 border-b border-slate-800">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
            Workforce Presence · Biometric Check-In Stream
          </div>
          <h1 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2.5 mt-0.5">
            <UserCheck className="w-5 h-5 text-emerald-400" />
            <span>Online Employees</span>
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            Displays staff currently checked in via biometric attendance terminals (independent of ERP portal logins).
            Employees clear automatically upon biometric check-out.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">

          <button
            type="button"
            onClick={() => setAutoRefreshEnabled((prev) => !prev)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition cursor-pointer ${
              autoRefreshEnabled
                ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/70'
                : 'bg-slate-800/80 text-slate-400 border-slate-700'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Auto-Sync: {autoRefreshEnabled ? '15s' : 'Paused'}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadSnapshot()}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Explicit Isolation Notice when Preview Sandbox Dataset is Active */}
      {usePreviewSandbox && (
        <div className="p-3.5 bg-amber-950/40 border border-amber-800/60 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-200">
          <div className="flex items-start gap-2.5">
            <FlaskConical className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-100">
                Isolated Local Preview Dataset (UI Testing Only):
              </span>{' '}
              Multi-branch biometric presence records below run strictly in browser memory scoped to tenant{' '}
              <span className="font-mono text-amber-100">{currentUser.companyId}</span>. No PostgreSQL or hardware writes occur.
            </div>
          </div>
          <button
            type="button"
            onClick={() => resetMultiBranchPreviewSandbox(currentUser.companyId, timezone)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-900/50 hover:bg-amber-800/60 border border-amber-700/70 text-[11px] font-semibold text-amber-100 cursor-pointer shrink-0 self-start sm:self-auto"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Sample Data</span>
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="p-4 bg-slate-900/80 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
            Currently Checked In
          </div>
          <div className="text-2xl font-bold text-emerald-400 font-mono tabular-nums mt-1">
            {visibleEmployees.length}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Active biometric sessions
          </div>
        </div>

        <div className="p-4 bg-slate-900/80 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
            Branches Active
          </div>
          <div className="text-2xl font-bold text-slate-100 font-mono tabular-nums mt-1">
            {activeBranchesRepresented}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Of {branches.length} company branches
          </div>
        </div>

        <div className="p-4 bg-slate-900/80 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
            Reachable via Mobile
          </div>
          <div className="text-2xl font-bold text-indigo-300 font-mono tabular-nums mt-1">
            {validMobileCount}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Valid registered mobile numbers
          </div>
        </div>

        <div className="p-4 bg-slate-900/80 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
            Last Synced ({timezone})
          </div>
          <div className="text-sm font-semibold text-slate-200 font-mono tabular-nums mt-2">
            {lastUpdatedIso
              ? formatTimeInTimezone(lastUpdatedIso, timezone, {
                  includeSeconds: true,
                  includeZoneAbbr: true,
                })
              : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1">
            {usePreviewSandbox ? 'Local Preview Adapter' : 'Biometric Attendance API'}
          </div>
        </div>
      </div>

      {/* Filters + Optional Preview Punch Simulator */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search employee, code, mobile, device..."
                aria-label="Search online employees"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>

            <div className="flex items-center gap-2">
              <Filter className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <label htmlFor="online-employees-branch-filter" className="text-xs text-slate-400 shrink-0">
                Branch:
              </label>
              <select
                id="online-employees-branch-filter"
                value={selectedBranchId}
                onChange={(e) => setSelectedBranchId(e.target.value)}
                className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              >
                <option value="ALL">All Branches ({onlineEmployees.length})</option>
                {branches.map((branch) => {
                  const count = onlineEmployees.filter((e) => e.branchId === branch.id).length;
                  return (
                    <option key={branch.id} value={branch.id}>
                      {branch.name} ({count})
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          {onNavigate && canViewMultiBranchBiometric(currentUser) && (
            <button
              type="button"
              onClick={() => onNavigate('biometric-branches')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-indigo-300 hover:text-indigo-200 bg-indigo-950/60 hover:bg-indigo-900/60 border border-indigo-800/60 rounded-lg transition cursor-pointer shrink-0 self-start md:self-auto"
            >
              <Building2 className="w-3.5 h-3.5" />
              <span>Branch Terminals</span>
            </button>
          )}
        </div>

        {/* Interactive Preview Sandbox Controls for testing live biometric Check-In / Check-Out */}
        {usePreviewSandbox && (
          <div className="pt-3 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div className="text-slate-400">
              <span className="font-semibold text-slate-300">Preview Punch Simulator:</span>{' '}
              Test immediate addition on Check-In and automatic removal on Check-Out.
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {offlineSandboxRoster.length > 0 ? (
                <>
                  <select
                    aria-label="Select offline employee to simulate check-in"
                    value={selectedPunchInEmployeeId}
                    onChange={(e) => setSelectedPunchInEmployeeId(e.target.value)}
                    className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                  >
                    {offlineSandboxRoster.map((emp) => (
                      <option key={emp.employeeId} value={emp.employeeId}>
                        {emp.fullName} ({emp.employeeCode}) · {emp.branchName}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      if (!selectedPunchInEmployeeId) return;
                      simulatePreviewBiometricPunch({
                        companyId: currentUser.companyId,
                        timezone,
                        employeeId: selectedPunchInEmployeeId,
                        inOutMode: 'CHECK_IN',
                      });
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition cursor-pointer"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>Simulate Check-In</span>
                  </button>
                </>
              ) : (
                <span className="text-[11px] font-mono text-emerald-400">
                  All preview roster staff currently checked in
                </span>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Error State */}
      {errorMessage && (
        <div className="p-4 bg-red-950/40 border border-red-800/60 rounded-xl flex items-center justify-between gap-3 text-xs text-red-200">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadSnapshot()}
            className="px-3 py-1 rounded-lg bg-red-900/60 hover:bg-red-800 text-red-100 font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Main Content List */}
      {isLoading ? (
        <div className="py-12 bg-slate-900/50 border border-slate-800 rounded-xl flex justify-center">
          <LoadingSpinner message="Loading currently checked-in biometric staff..." size="md" />
        </div>
      ) : visibleEmployees.length === 0 ? (
        <EmptyState
          icon={<UserCheck className="w-7 h-7 text-slate-400" />}
          title="No Employees Currently Checked In"
          description={
            searchQuery.trim() || selectedBranchId !== 'ALL'
              ? 'No checked-in biometric employees match the current branch or search filter.'
              : 'Employees appear here automatically when a biometric Check-In punch is recorded without a matching Check-Out.'
          }
        />
      ) : (
        <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden divide-y divide-slate-800/80">
          {/* Desktop Column Header */}
          <div className="hidden md:grid md:grid-cols-12 gap-4 px-5 py-3 bg-slate-900/95 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <div className="col-span-4">Employee</div>
            <div className="col-span-2">Registered Mobile</div>
            <div className="col-span-3">Branch &amp; Terminal</div>
            <div className="col-span-3 text-right">Biometric Check-In</div>
          </div>

          {visibleEmployees.map((emp) => {
            const telHref = sanitizeTelHref(emp.phone);
            const checkInDate = formatDateInTimezone(emp.checkInTime, timezone);
            const checkInClock = formatTimeInTimezone(emp.checkInTime, timezone, {
              includeZoneAbbr: true,
            });

            return (
              <div
                key={emp.employeeId}
                data-testid={`online-employee-row-${emp.employeeCode}`}
                className="p-4 md:px-5 md:py-3.5 hover:bg-slate-800/30 transition-colors flex flex-col md:grid md:grid-cols-12 md:items-center gap-3 md:gap-4"
              >
                {/* Employee Avatar, Name & Code */}
                <div className="md:col-span-4 flex items-center justify-between gap-3 min-w-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <EmployeeAvatar fullName={emp.fullName} photoUrl={emp.photoUrl} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-slate-100 truncate">
                          {emp.fullName}
                        </span>
                      </div>
                      <div className="text-xs text-slate-400 truncate">
                        <span className="font-mono text-indigo-300">{emp.employeeCode}</span>
                        {emp.designationName ? ` · ${emp.designationName}` : ''}
                      </div>
                    </div>
                  </div>

                  {/* Mobile-only Call button (md:hidden) — ONLY beside employees with a valid registered phone */}
                  {telHref && (
                    <a
                      href={`tel:${telHref}`}
                      aria-label={`Call ${emp.fullName}`}
                      className="md:hidden inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-sm transition shrink-0"
                    >
                      <Phone className="w-4 h-4" />
                      <span>Call</span>
                    </a>
                  )}
                </div>

                {/* Registered Mobile Number */}
                <div className="md:col-span-2 flex items-center justify-between md:block text-xs">
                  <span className="text-slate-500 md:hidden">Mobile:</span>
                  {emp.phone ? (
                    <span className="font-mono tabular-nums text-slate-200">{emp.phone}</span>
                  ) : (
                    <span className="text-slate-500 italic">Not registered</span>
                  )}
                </div>

                {/* Branch & Biometric Device */}
                <div className="md:col-span-3 flex items-start justify-between md:block text-xs min-w-0">
                  <span className="text-slate-500 md:hidden">Branch:</span>
                  <div className="text-right md:text-left min-w-0">
                    <div className="flex items-center md:justify-start justify-end gap-1.5 font-medium text-slate-200 truncate">
                      <Building2 className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                      <span className="truncate">{emp.branchName}</span>
                    </div>
                    <div className="flex items-center md:justify-start justify-end gap-1 text-[11px] text-slate-400 font-mono truncate mt-0.5">
                      <Fingerprint className="w-3 h-3 text-emerald-400 shrink-0" />
                      <span className="truncate">
                        {emp.deviceName} ({emp.deviceModel})
                      </span>
                    </div>
                  </div>
                </div>

                {/* Biometric Check-in Date & Time (+ Preview Check-Out button if sandbox) */}
                <div className="md:col-span-3 flex items-center justify-between md:justify-end gap-3 text-xs">
                  <span className="text-slate-500 md:hidden">Checked in:</span>
                  <div
                    className="text-right font-mono tabular-nums"
                    title={`Check-in UTC: ${formatUtcTimestamp(emp.checkInTime)} | Full: ${formatDateTimeInTimezone(
                      emp.checkInTime,
                      timezone,
                      { includeSeconds: true, includeZoneAbbr: true }
                    )}`}
                  >
                    <div className="font-semibold text-emerald-300">{checkInClock}</div>
                    <div className="text-[11px] text-slate-400">
                      {checkInDate} · {formatElapsedSince(emp.checkInTime)} on-site
                    </div>
                  </div>

                  {usePreviewSandbox && (
                    <button
                      type="button"
                      onClick={() =>
                        simulatePreviewBiometricPunch({
                          companyId: currentUser.companyId,
                          timezone,
                          employeeId: emp.employeeId,
                          inOutMode: 'CHECK_OUT',
                          deviceId: emp.deviceId,
                        })
                      }
                      title={`Simulate biometric Check-Out for ${emp.fullName}`}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-rose-950/70 hover:text-rose-200 border border-slate-700 hover:border-rose-800/70 text-[11px] font-medium text-slate-300 transition cursor-pointer shrink-0"
                    >
                      <LogOut className="w-3 h-3" />
                      <span>Check-Out</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
