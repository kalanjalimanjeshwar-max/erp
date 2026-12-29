import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Building2,
  Cpu,
  Plus,
  RefreshCw,
  Server,
  Wifi,
  WifiOff,
  ShieldCheck,
  History,
  FileSpreadsheet,
  ArrowRight,
  Download,
  FlaskConical,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  X,
  Activity,
  Lock,
  CopyCheck,
  UserCheck,
} from 'lucide-react';
import { api, ApiError } from '../services/api.ts';
import { LoadingSpinner } from '../components/common/LoadingSpinner.tsx';
import { EmptyState } from '../components/common/EmptyState.tsx';
import { AccessDenied } from '../components/common/AccessDenied.tsx';
import {
  AuthUser,
  BiometricProtocolType,
  BranchAttendanceReportRow,
  BranchBridgeAgentItem,
  BranchBridgeSyncLogItem,
  CompanyBranchItem,
  CompanyProfile,
  DevicePunchHistoryItem,
  MultiBranchBiometricDevice,
  OnlineEmployeeItem,
} from '../../shared/types.ts';
import {
  formatDateInTimezone,
  formatDateTimeInTimezone,
  formatUtcTimestamp,
  getEffectiveTimeZone,
} from '../../shared/timezone.ts';
import { buildCsvString } from '../../shared/export/csv-builder.ts';
import {
  canManageBranches,
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
} from '../utils/authSessionState.ts';
import {
  BIOMETRIC_PROTOCOL_CATALOG,
  addPreviewBiometricDevice,
  addPreviewBranch,
  fetchLiveBiometricSnapshot,
  getMultiBranchPreviewSnapshot,
  resetMultiBranchPreviewSandbox,
  subscribeMultiBranchPreview,
  testDuplicatePunchIdempotencyInPreview,
  togglePreviewBridgeOffline,
} from '../services/multiBranchBiometricData.ts';

type MultiBranchTab = 'overview' | 'devices' | 'bridges' | 'reports';

interface MultiBranchBiometricPageProps {
  currentUser: AuthUser;
  companyProfile?: CompanyProfile | null;
  onNavigate?: (tab: string) => void;
}

function getProtocolLabel(protocol: BiometricProtocolType): string {
  return (
    BIOMETRIC_PROTOCOL_CATALOG.find((opt) => opt.protocol === protocol)?.label || protocol
  );
}

export const MultiBranchBiometricPage: React.FC<MultiBranchBiometricPageProps> = ({
  currentUser,
  companyProfile,
  onNavigate,
}) => {
  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const isAuthorized = canViewMultiBranchBiometric(currentUser);
  const canViewOnline = canViewOnlineEmployees(currentUser);
  const canAddBranch = canManageBranches(currentUser);
  const canCreateBiometric =
    currentUser.role === 'SUPER_ADMIN' || currentUser.effectivePermissions?.BIOMETRIC?.CREATE !== false;
  const isPreviewSession = Boolean(currentUser.isPreview);

  const [usePreviewSandbox, setUsePreviewSandbox] = useState<boolean>(isPreviewSession);
  const [activeTab, setActiveTab] = useState<MultiBranchTab>('overview');
  const [selectedBranchId, setSelectedBranchId] = useState<string>('ALL');
  const [reportDate, setReportDate] = useState<string>(() =>
    formatDateInTimezone(new Date(), timezone)
  );
  const [selectedDeviceForHistory, setSelectedDeviceForHistory] =
    useState<MultiBranchBiometricDevice | null>(null);

  const [branches, setBranches] = useState<CompanyBranchItem[]>([]);
  const [devices, setDevices] = useState<MultiBranchBiometricDevice[]>([]);
  const [bridgeAgents, setBridgeAgents] = useState<BranchBridgeAgentItem[]>([]);
  const [syncLogs, setSyncLogs] = useState<BranchBridgeSyncLogItem[]>([]);
  const [punchHistory, setPunchHistory] = useState<DevicePunchHistoryItem[]>([]);
  const [onlineEmployees, setOnlineEmployees] = useState<OnlineEmployeeItem[]>([]);
  const [attendanceReports, setAttendanceReports] = useState<BranchAttendanceReportRow[]>([]);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [createdApiKeyNotice, setCreatedApiKeyNotice] = useState<{
    terminalName: string;
    apiKey: string;
  } | null>(null);

  // Add Branch Modal State
  const [isBranchModalOpen, setIsBranchModalOpen] = useState<boolean>(false);
  const [branchCode, setBranchCode] = useState<string>('');
  const [branchName, setBranchName] = useState<string>('');
  const [branchCity, setBranchCity] = useState<string>('');
  const [branchAddress, setBranchAddress] = useState<string>('');
  const [branchFormError, setBranchFormError] = useState<string | null>(null);

  // Register Multi-Model Device Modal State
  const [isDeviceModalOpen, setIsDeviceModalOpen] = useState<boolean>(false);
  const [devBranchId, setDevBranchId] = useState<string>('');
  const [devCode, setDevCode] = useState<string>('');
  const [devName, setDevName] = useState<string>('');
  const [devProtocol, setDevProtocol] = useState<BiometricProtocolType>('ZKTECO_ADMS_HTTP');
  const [devManufacturer, setDevManufacturer] = useState<string>('ZKTeco');
  const [devModel, setDevModel] = useState<string>('ZKTeco-SpeedFace-V5L');
  const [devSerial, setDevSerial] = useState<string>('');
  const [devHost, setDevHost] = useState<string>('192.168.10.50');
  const [devPort, setDevPort] = useState<number>(8081);
  const [devNotes, setDevNotes] = useState<string>('');
  const [deviceFormError, setDeviceFormError] = useState<string | null>(null);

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
    setSelectedDeviceForHistory(null);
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
        const snap =
          isPreviewSession && usePreviewSandbox
            ? getMultiBranchPreviewSnapshot(currentUser.companyId, timezone, reportDate)
            : await fetchLiveBiometricSnapshot({
                companyId: currentUser.companyId,
                timezone,
                reportDate,
              });

        if (!isMountedRef.current || seq !== requestSeqRef.current) return;
        setBranches(snap.branches);
        setDevices(snap.devices);
        setBridgeAgents(snap.bridgeAgents);
        setSyncLogs(snap.syncLogs);
        setPunchHistory(snap.punchHistory);
        setOnlineEmployees(snap.onlineEmployees);
        setAttendanceReports(snap.attendanceReports);
        const realBranches = snap.branches.filter((b) => b.id !== 'UNASSIGNED');
        setDevBranchId((prev) =>
          realBranches.some((b) => b.id === prev) ? prev : realBranches[0]?.id || ''
        );
        setErrorMessage(null);
      } catch (err: unknown) {
        if (!isMountedRef.current || seq !== requestSeqRef.current) return;
        const msg =
          err instanceof ApiError
            ? err.message
            : err instanceof Error
            ? err.message
            : 'Unable to load multi-branch biometric telemetry.';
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
    [isAuthorized, isPreviewSession, usePreviewSandbox, currentUser.companyId, timezone, reportDate]
  );

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!(isPreviewSession && usePreviewSandbox)) return;
    return subscribeMultiBranchPreview(() => {
      void loadSnapshot({ silent: true });
    });
  }, [isPreviewSession, usePreviewSandbox, loadSnapshot]);

  // Company-isolated filtered projections
  const filteredDevices = useMemo(() => {
    return devices.filter(
      (d) =>
        d.companyId === currentUser.companyId &&
        (selectedBranchId === 'ALL' || d.branchId === selectedBranchId)
    );
  }, [devices, currentUser.companyId, selectedBranchId]);

  const filteredAgents = useMemo(() => {
    return bridgeAgents.filter(
      (a) =>
        a.companyId === currentUser.companyId &&
        (selectedBranchId === 'ALL' || a.branchId === selectedBranchId)
    );
  }, [bridgeAgents, currentUser.companyId, selectedBranchId]);

  const filteredLogs = useMemo(() => {
    return syncLogs.filter(
      (l) =>
        l.companyId === currentUser.companyId &&
        (selectedBranchId === 'ALL' || l.branchId === selectedBranchId)
    );
  }, [syncLogs, currentUser.companyId, selectedBranchId]);

  const filteredReports = useMemo(() => {
    return attendanceReports.filter(
      (r) => selectedBranchId === 'ALL' || r.branchId === selectedBranchId
    );
  }, [attendanceReports, selectedBranchId]);

  const selectedDevicePunches = useMemo(() => {
    if (!selectedDeviceForHistory) return [];
    return punchHistory.filter((p) => p.deviceId === selectedDeviceForHistory.id);
  }, [punchHistory, selectedDeviceForHistory]);

  const assignableBranches = useMemo(
    () => branches.filter((b) => b.id !== 'UNASSIGNED'),
    [branches]
  );

  const visibleBranches = useMemo(
    () => branches.filter((b) => selectedBranchId === 'ALL' || b.id === selectedBranchId),
    [branches, selectedBranchId]
  );

  const visibleOnlineCount = useMemo(
    () =>
      onlineEmployees.filter(
        (e) =>
          e.companyId === currentUser.companyId &&
          (selectedBranchId === 'ALL' || e.branchId === selectedBranchId)
      ).length,
    [onlineEmployees, currentUser.companyId, selectedBranchId]
  );

  const isActiveDevice = useCallback(
    (d: MultiBranchBiometricDevice) => d.isActive !== false && d.connectionStatus !== 'DEACTIVATED',
    []
  );

  const totals = useMemo(() => {
    const activeDevices = filteredDevices.filter(isActiveDevice);
    const deactivatedDevices = filteredDevices.length - activeDevices.length;
    const onlineDevices = activeDevices.filter((d) => d.connectionStatus === 'ONLINE').length;
    const offlineDevices = activeDevices.length - onlineDevices;
    const offlineQueues = filteredAgents.reduce((acc, a) => acc + a.offlineQueueCount, 0);
    const duplicatesBlocked = filteredReports.reduce(
      (acc, r) => acc + r.duplicatesSuppressedCount,
      0
    );
    return {
      branchCount: visibleBranches.length,
      deviceCount: activeDevices.length,
      onlineDevices,
      offlineDevices,
      deactivatedDevices,
      checkedInCount: visibleOnlineCount,
      offlineQueues,
      duplicatesBlocked,
    };
  }, [visibleBranches, filteredDevices, isActiveDevice, filteredAgents, filteredReports, visibleOnlineCount]);

  const handleProtocolChange = (nextProtocol: BiometricProtocolType) => {
    setDevProtocol(nextProtocol);
    const opt = BIOMETRIC_PROTOCOL_CATALOG.find((item) => item.protocol === nextProtocol);
    if (opt) {
      setDevManufacturer(opt.manufacturer);
      setDevModel(opt.defaultModel);
      setDevPort(opt.defaultPort);
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    setBranchFormError(null);

    if (isPreviewSession && usePreviewSandbox) {
      if (!branchCode.trim() || !branchName.trim() || !branchCity.trim()) {
        setBranchFormError('Branch code, branch name, and city are required.');
        return;
      }
      const created = addPreviewBranch({
        companyId: currentUser.companyId,
        timezone,
        code: branchCode,
        name: branchName,
        city: branchCity,
        address: branchAddress,
      });
      setFeedbackBanner(`Added preview branch "${created.name}" (${created.code}) with dedicated local bridge agent.`);
      setBranchCode('');
      setBranchName('');
      setBranchCity('');
      setBranchAddress('');
      setIsBranchModalOpen(false);
      return;
    }

    if (!branchCode.trim() || !branchName.trim()) {
      setBranchFormError('Branch code and branch name are required.');
      return;
    }

    setIsSubmitting(true);
    try {
      const created = await api.createBranch({
        code: branchCode.trim().toUpperCase(),
        name: branchName.trim(),
        city: branchCity.trim() || undefined,
        address: branchAddress.trim() || undefined,
        timezone,
      });
      setFeedbackBanner(`Created branch "${created.name}" (${created.code}).`);
      setBranchCode('');
      setBranchName('');
      setBranchCity('');
      setBranchAddress('');
      setIsBranchModalOpen(false);
      setDevBranchId(created.id);
      await loadSnapshot({ silent: true });
    } catch (err: unknown) {
      setBranchFormError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Unable to create branch.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateDevice = async (e: React.FormEvent) => {
    e.preventDefault();
    setDeviceFormError(null);

    if (isPreviewSession && usePreviewSandbox) {
      if (!devBranchId || !devName.trim() || !devSerial.trim() || !devHost.trim()) {
        setDeviceFormError('Branch assignment, device name, serial number, and LAN IP/host are required.');
        return;
      }
      const created = addPreviewBiometricDevice({
        companyId: currentUser.companyId,
        timezone,
        branchId: devBranchId,
        deviceCode: devCode.trim() || `DEV-${Math.floor(100 + Math.random() * 900)}`,
        name: devName,
        manufacturer: devManufacturer,
        model: devModel,
        serialNumber: devSerial,
        protocol: devProtocol,
        host: devHost,
        port: Number(devPort) || 4370,
        notes: devNotes,
      });
      setFeedbackBanner(
        `Registered ${created.manufacturer} ${created.model} (${created.protocol}) under ${created.branchName}.`
      );
      setDevCode('');
      setDevName('');
      setDevSerial('');
      setDevNotes('');
      setIsDeviceModalOpen(false);
      return;
    }

    if (!devName.trim() || !devSerial.trim()) {
      setDeviceFormError('Device name and serial number are required.');
      return;
    }

    setIsSubmitting(true);
    try {
      const assignedBranch = assignableBranches.find((b) => b.id === devBranchId);
      const created = await api.createBiometricTerminal({
        deviceCode: devCode.trim() || undefined,
        name: devName.trim(),
        deviceSerialNumber: devSerial.trim(),
        branchId: devBranchId || undefined,
        manufacturer: devManufacturer.trim() || undefined,
        terminalModel: devModel.trim() || 'eSSL-X2008',
        protocol: devProtocol,
        ipAddress: devHost.trim() || undefined,
        port: Number(devPort) || 4370,
        location: assignedBranch?.name || undefined,
        notes: devNotes.trim() || undefined,
      });
      setFeedbackBanner(
        `Registered biometric device "${created.terminal.name}" (${created.terminal.protocol || devProtocol})${
          created.terminal.branchName ? ` under ${created.terminal.branchName}` : ''
        }.`
      );
      setCreatedApiKeyNotice({
        terminalName: created.terminal.name,
        apiKey: created.apiKey,
      });
      setDevCode('');
      setDevName('');
      setDevSerial('');
      setDevNotes('');
      setIsDeviceModalOpen(false);
      await loadSnapshot({ silent: true });
    } catch (err: unknown) {
      setDeviceFormError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : 'Unable to register biometric device.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExportBranchReportCsv = () => {
    const headers = [
      'Branch Code',
      'Branch Name',
      'Report Date',
      'Assigned Employees',
      'Currently Checked In',
      'Checked In Today',
      'Checked Out Today',
      'Late Arrivals',
      'Duplicates Suppressed',
      'Offline Queued Punches',
    ];
    const rows = filteredReports.map((r) => [
      r.branchCode,
      r.branchName,
      r.reportDate,
      r.totalAssignedEmployees,
      r.currentlyOnlineCount,
      r.checkedInTodayCount,
      r.checkedOutCount,
      r.lateCount,
      r.duplicatesSuppressedCount,
      r.offlineQueuedCount,
    ]);

    const csv = buildCsvString(headers, rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `branch-biometric-attendance-${reportDate}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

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
          <div className="text-[11px] font-semibold uppercase tracking-wider text-indigo-400">
            Distributed Biometric Architecture · Multi-Branch &amp; Multi-Vendor
          </div>
          <h1 className="text-xl font-bold tracking-tight text-slate-100 flex items-center gap-2.5 mt-0.5">
            <Building2 className="w-5 h-5 text-indigo-400" />
            <span>Multi-Branch Biometric Integration</span>
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            Centralized monitoring across company branches, heterogeneous biometric devices, local branch HTTPS bridges, and offline queue resilience.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onNavigate && (
            <>
              {canViewOnline && (
                <button
                  type="button"
                  onClick={() => onNavigate('online-employees')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-300 bg-emerald-950/60 hover:bg-emerald-900/60 border border-emerald-800/70 rounded-lg transition cursor-pointer"
                >
                  <UserCheck className="w-3.5 h-3.5" />
                  <span>Online Employees</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigate('biometric')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition cursor-pointer"
              >
                <Server className="w-3.5 h-3.5 text-indigo-400" />
                <span>eSSL X2008 Terminals</span>
              </button>
            </>
          )}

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

      {/* Preview Sandbox Isolation Banner */}
      {usePreviewSandbox && (
        <div className="p-3.5 bg-amber-950/40 border border-amber-800/60 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-amber-200">
          <div className="flex items-start gap-2.5">
            <FlaskConical className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-amber-100">
                Isolated Multi-Branch UI Preview Dataset:
              </span>{' '}
              Branch masters, heterogeneous device protocols, and bridge queue simulations run solely in browser memory for tenant{' '}
              <span className="font-mono text-amber-100">{currentUser.companyId}</span>. Production PostgreSQL schema &amp; eSSL bridge processes are untouched.
            </div>
          </div>
          <button
            type="button"
            onClick={() => resetMultiBranchPreviewSandbox(currentUser.companyId, timezone)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-900/50 hover:bg-amber-800/60 border border-amber-700/70 text-[11px] font-semibold text-amber-100 cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Sandbox</span>
          </button>
        </div>
      )}

      {feedbackBanner && (
        <div className="p-3 bg-emerald-950/50 border border-emerald-800/60 rounded-xl flex items-center justify-between text-xs text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{feedbackBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedbackBanner(null)}
            aria-label="Dismiss notification"
            className="text-emerald-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {createdApiKeyNotice && (
        <div className="p-3.5 bg-indigo-950/60 border border-indigo-700/70 rounded-xl flex items-start justify-between gap-3 text-xs text-indigo-100">
          <div className="space-y-1">
            <div className="font-semibold text-indigo-200">
              One-Time Bridge API Key for {createdApiKeyNotice.terminalName}
            </div>
            <div className="text-slate-300">
              Store this API key securely in your branch bridge configuration. It will not be displayed again:
            </div>
            <div className="font-mono bg-slate-950/80 border border-indigo-800/60 px-2.5 py-1.5 rounded text-emerald-300 break-all">
              {createdApiKeyNotice.apiKey}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setCreatedApiKeyNotice(null)}
            aria-label="Dismiss API key notice"
            className="text-indigo-300 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="p-3.5 bg-red-950/40 border border-red-800/60 rounded-xl flex items-center justify-between text-xs text-red-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadSnapshot()}
            className="px-3 py-1 bg-red-900/60 hover:bg-red-800 rounded-lg font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Company-Wide Telemetry Strip */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Branches</div>
          <div className="text-xl font-bold text-slate-100 font-mono tabular-nums mt-1">
            {totals.branchCount}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {selectedBranchId === 'ALL' ? 'Company locations' : 'Selected branch'}
          </div>
        </div>
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Biometric Devices</div>
          <div className="text-xl font-bold text-indigo-300 font-mono tabular-nums mt-1">
            {totals.deviceCount}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {totals.onlineDevices} online · {totals.offlineDevices} offline
            {totals.deactivatedDevices > 0 ? ` · ${totals.deactivatedDevices} deactivated` : ''}
          </div>
        </div>
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Checked In Now</div>
          <div className="text-xl font-bold text-emerald-400 font-mono tabular-nums mt-1">
            {totals.checkedInCount}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">
            {selectedBranchId === 'ALL' ? 'Across all branches (live)' : 'Selected branch (live)'}
          </div>
        </div>
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Offline Buffer</div>
          <div
            className={`text-xl font-bold font-mono tabular-nums mt-1 ${
              totals.offlineQueues > 0 ? 'text-amber-300' : 'text-slate-200'
            }`}
          >
            {totals.offlineQueues}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Queued bridge punches</div>
        </div>
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Duplicates Blocked</div>
          <div className="text-xl font-bold text-cyan-300 font-mono tabular-nums mt-1">
            {totals.duplicatesBlocked}
          </div>
          <div className="text-[11px] text-slate-400 mt-0.5">Idempotency protected</div>
        </div>
        <div className="p-3.5 bg-slate-900/75 border border-slate-800 rounded-xl">
          <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Bridge Transport</div>
          <div className="text-sm font-bold text-emerald-300 font-mono mt-2 flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5" />
            <span>TLS 1.3 HTTPS</span>
          </div>
          <div className="text-[11px] text-slate-400 mt-1">Cross-platform bridge</div>
        </div>
      </div>

      {/* Shared Pipeline Banner */}
      <div className="p-4 bg-slate-900/60 border border-slate-800 rounded-xl flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-slate-300">
          <span className="px-2 py-1 rounded bg-slate-800 border border-slate-700 font-mono text-indigo-300">
            Biometric Device
          </span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-500" />
          <span className="px-2 py-1 rounded bg-slate-800 border border-slate-700 font-mono text-cyan-300">
            Local Branch Bridge (Win / Linux)
          </span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-500" />
          <span className="px-2 py-1 rounded bg-slate-800 border border-slate-700 font-mono text-emerald-300">
            HTTPS + API Key
          </span>
          <ArrowRight className="w-3.5 h-3.5 text-slate-500" />
          <span className="px-2 py-1 rounded bg-slate-800 border border-slate-700 font-mono text-violet-300">
            Central CoreERP → PostgreSQL
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <label htmlFor="multibranch-branch-scope" className="text-slate-400">
            Branch Scope:
          </label>
          <select
            id="multibranch-branch-scope"
            value={selectedBranchId}
            onChange={(e) => {
              setSelectedBranchId(e.target.value);
              setSelectedDeviceForHistory(null);
            }}
            className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="ALL">All Branches ({branches.length})</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.code} · {b.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Sub-module Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-900 border border-slate-800 rounded-xl w-fit">
        <button
          type="button"
          onClick={() => setActiveTab('overview')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer ${
            activeTab === 'overview'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
          }`}
        >
          <Activity className="w-3.5 h-3.5" />
          <span>Company-Wide Summary</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('devices')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer ${
            activeTab === 'devices'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
          }`}
        >
          <Cpu className="w-3.5 h-3.5" />
          <span>Branches &amp; Devices ({filteredDevices.length})</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('bridges')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer ${
            activeTab === 'bridges'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
          }`}
        >
          <ShieldCheck className="w-3.5 h-3.5" />
          <span>Bridge Sync &amp; Offline Queue</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('reports')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer ${
            activeTab === 'reports'
              ? 'bg-indigo-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
          }`}
        >
          <FileSpreadsheet className="w-3.5 h-3.5" />
          <span>Branch Attendance Reports</span>
        </button>
      </div>

      {isLoading ? (
        <div className="py-12 bg-slate-900/50 border border-slate-800 rounded-xl flex justify-center">
          <LoadingSpinner message="Loading branch biometric telemetry..." size="md" />
        </div>
      ) : (
        <>
          {/* TAB 1: COMPANY-WIDE ATTENDANCE & BRANCH SUMMARY */}
          {activeTab === 'overview' && (
            <div className="space-y-4">
              {branches.length === 0 ? (
                <EmptyState
                  icon={<Building2 className="w-7 h-7 text-indigo-400" />}
                  title="No Branches Configured"
                  description="Register biometric terminals with branch locations or enable Local Preview Sandbox to inspect multi-branch distribution."
                />
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {branches
                    .filter((b) => selectedBranchId === 'ALL' || b.id === selectedBranchId)
                    .map((branch) => {
                      const branchDevices = devices.filter((d) => d.branchId === branch.id);
                      const activeBranchDevices = branchDevices.filter(isActiveDevice);
                      const deactivatedBranchCount = branchDevices.length - activeBranchDevices.length;
                      const onlineDevCount = activeBranchDevices.filter(
                        (d) => d.connectionStatus === 'ONLINE'
                      ).length;
                      const report = attendanceReports.find((r) => r.branchId === branch.id);
                      const agent = bridgeAgents.find((a) => a.branchId === branch.id);

                      return (
                        <div
                          key={branch.id}
                          className="p-5 bg-slate-900 border border-slate-800 rounded-xl space-y-4"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-950/70 text-indigo-300 border border-indigo-800/60">
                                  {branch.code}
                                </span>
                                {branch.isHeadquarters && (
                                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                                    HQ
                                  </span>
                                )}
                              </div>
                              <h3 className="text-sm font-bold text-slate-100 mt-1.5">
                                {branch.name}
                              </h3>
                              <p className="text-xs text-slate-400">
                                {branch.city} · {branch.timezone}
                              </p>
                            </div>

                            <span
                              className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                                agent?.status === 'ONLINE'
                                  ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60'
                                  : 'bg-amber-950/60 text-amber-300 border-amber-800/60'
                              }`}
                            >
                              Bridge: {agent?.status || 'OFFLINE'}
                            </span>
                          </div>

                          <div className="grid grid-cols-3 gap-2 pt-3 border-t border-slate-800 text-xs">
                            <div>
                              <div className="text-slate-400 text-[11px]">Online Staff</div>
                              <div className="font-mono tabular-nums font-bold text-emerald-400 text-base">
                                {report?.currentlyOnlineCount ?? 0}
                              </div>
                            </div>
                            <div>
                              <div className="text-slate-400 text-[11px]">Devices</div>
                              <div className="font-mono tabular-nums font-bold text-slate-100 text-base">
                                {onlineDevCount}/{activeBranchDevices.length}
                              </div>
                              {deactivatedBranchCount > 0 && (
                                <div className="text-[10px] text-slate-500 font-mono">
                                  {deactivatedBranchCount} deactivated
                                </div>
                              )}
                            </div>
                            <div>
                              <div className="text-slate-400 text-[11px]">Queued</div>
                              <div className="font-mono tabular-nums font-bold text-amber-300 text-base">
                                {agent?.offlineQueueCount ?? 0}
                              </div>
                            </div>
                          </div>

                          <div className="pt-2 flex items-center justify-between gap-2 text-[11px]">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedBranchId(branch.id);
                                setActiveTab('devices');
                              }}
                              className="text-indigo-400 hover:text-indigo-300 font-semibold cursor-pointer"
                            >
                              View Branch Devices &rarr;
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedBranchId(branch.id);
                                setActiveTab('reports');
                              }}
                              className="text-slate-400 hover:text-slate-200 cursor-pointer"
                            >
                              Branch Report
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          )}

          {/* TAB 2: BRANCHES & MULTI-MODEL BIOMETRIC DEVICES */}
          {activeTab === 'devices' && (
            <div className="space-y-4">
              {(canAddBranch || usePreviewSandbox || canCreateBiometric) && (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {canAddBranch && (
                    <button
                      type="button"
                      onClick={() => {
                        setBranchFormError(null);
                        setIsBranchModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5 text-indigo-400" />
                      <span>{usePreviewSandbox ? 'Add Branch (Preview)' : 'Add Branch'}</span>
                    </button>
                  )}
                  {(usePreviewSandbox || canCreateBiometric) && (
                    <button
                      type="button"
                      onClick={() => {
                        setDeviceFormError(null);
                        setIsDeviceModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg cursor-pointer shadow-sm"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{usePreviewSandbox ? 'Register Device (Multi-Model)' : 'Register Device'}</span>
                    </button>
                  )}
                </div>
              )}

              {filteredDevices.length === 0 ? (
                <EmptyState
                  icon={<Cpu className="w-7 h-7 text-indigo-400" />}
                  title="No Biometric Devices in Selected Branch"
                  description="Select All Branches or register a biometric device for this branch."
                />
              ) : (
                <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 bg-slate-900/95 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                          <th className="py-3 px-4">Device &amp; ID</th>
                          <th className="py-3 px-4">Branch</th>
                          <th className="py-3 px-4">Model &amp; Protocol</th>
                          <th className="py-3 px-4">Endpoint &amp; Serial</th>
                          <th className="py-3 px-4">Status &amp; Last Sync</th>
                          <th className="py-3 px-4 text-right">Punch History</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {filteredDevices.map((dev) => {
                          const isOnline = dev.connectionStatus === 'ONLINE';
                          const isDeactivated = dev.connectionStatus === 'DEACTIVATED' || !dev.isActive;
                          const isSelected = selectedDeviceForHistory?.id === dev.id;
                          return (
                            <tr
                              key={dev.id}
                              className={`hover:bg-slate-800/30 transition-colors ${
                                isSelected ? 'bg-indigo-950/20' : ''
                              }`}
                            >
                              <td className="py-3 px-4">
                                <div className="font-semibold text-slate-100">{dev.name}</div>
                                <div className="text-[11px] font-mono text-indigo-300 mt-0.5">
                                  {dev.deviceCode ? `${dev.deviceCode} · ` : ''}
                                  Bridge {dev.bridgeHost || dev.bridgeAgentId}
                                </div>
                              </td>
                              <td className="py-3 px-4 text-slate-200">{dev.branchName}</td>
                              <td className="py-3 px-4">
                                <div className="text-slate-100 font-medium">
                                  {dev.manufacturer || 'Not specified'}
                                  {dev.model ? ` ${dev.model}` : ''}
                                </div>
                                <div className="text-[11px] font-mono text-slate-400 mt-0.5">
                                  {dev.protocol || 'Not specified'}
                                </div>
                              </td>
                              <td className="py-3 px-4 font-mono tabular-nums text-slate-300">
                                <div>
                                  {dev.host}:{dev.port}
                                </div>
                                <div className="text-[11px] text-slate-400 mt-0.5">
                                  SN: {dev.serialNumber}
                                </div>
                              </td>
                              <td className="py-3 px-4">
                                <div
                                  className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold ${
                                    isDeactivated
                                      ? 'text-slate-400'
                                      : isOnline
                                      ? 'text-emerald-400'
                                      : 'text-amber-300'
                                  }`}
                                >
                                  {isOnline ? (
                                    <Wifi className="w-3.5 h-3.5" />
                                  ) : (
                                    <WifiOff className="w-3.5 h-3.5" />
                                  )}
                                  <span>{dev.connectionStatus}</span>
                                </div>
                                <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                                  {dev.lastSyncAt
                                    ? formatDateTimeInTimezone(dev.lastSyncAt, timezone, {
                                        includeZoneAbbr: true,
                                      })
                                    : 'No sync yet'}
                                </div>
                              </td>
                              <td className="py-3 px-4 text-right">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedDeviceForHistory(isSelected ? null : dev)
                                  }
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 cursor-pointer"
                                >
                                  <History className="w-3.5 h-3.5 text-indigo-400" />
                                  <span>{isSelected ? 'Hide History' : 'Punch History'}</span>
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Device-Specific Punch History Drawer/Panel */}
              {selectedDeviceForHistory && (
                <div className="bg-slate-900 border border-indigo-800/60 rounded-xl p-5 space-y-3">
                  <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-800">
                    <div>
                      <h3 className="text-sm font-bold text-slate-100">
                        Device Punch History — {selectedDeviceForHistory.name}
                      </h3>
                      <p className="text-xs text-slate-400 font-mono mt-0.5">
                        {selectedDeviceForHistory.branchName} ·{' '}
                        {selectedDeviceForHistory.manufacturer || 'Not specified'}
                        {selectedDeviceForHistory.model ? ` ${selectedDeviceForHistory.model}` : ''} (
                        {selectedDeviceForHistory.serialNumber})
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedDeviceForHistory(null)}
                      className="text-xs text-slate-400 hover:text-white cursor-pointer"
                    >
                      Close
                    </button>
                  </div>

                  {selectedDevicePunches.length === 0 ? (
                    <div className="text-xs text-slate-400 py-4 text-center">
                      No biometric punch events recorded for this device in the current window.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="border-b border-slate-800 text-[11px] text-slate-400 uppercase">
                            <th className="py-2 px-3">Original Punch Time</th>
                            <th className="py-2 px-3">Employee</th>
                            <th className="py-2 px-3">Direction</th>
                            <th className="py-2 px-3">Verify Mode</th>
                            <th className="py-2 px-3">Sync Status</th>
                            <th className="py-2 px-3">Idempotency Key</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60">
                          {selectedDevicePunches.map((punch) => (
                            <tr key={punch.id}>
                              <td
                                className="py-2 px-3 font-mono tabular-nums text-slate-200"
                                title={`UTC: ${formatUtcTimestamp(punch.punchTime)}`}
                              >
                                {formatDateTimeInTimezone(punch.punchTime, timezone, {
                                  includeSeconds: true,
                                  includeZoneAbbr: true,
                                })}
                              </td>
                              <td className="py-2 px-3 text-slate-200">
                                {punch.employeeName ? (
                                  <span>
                                    {punch.employeeName}{' '}
                                    <span className="font-mono text-indigo-300">
                                      ({punch.employeeCode})
                                    </span>
                                  </span>
                                ) : (
                                  <span className="font-mono text-slate-400">
                                    Enroll #{punch.userEnrollmentId}
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 font-mono">
                                <span
                                  className={
                                    punch.inOutMode === 'CHECK_IN'
                                      ? 'text-emerald-400'
                                      : 'text-amber-300'
                                  }
                                >
                                  {punch.inOutMode}
                                </span>
                              </td>
                              <td className="py-2 px-3 font-mono text-slate-400">
                                {punch.verifyType}
                              </td>
                              <td className="py-2 px-3 font-mono">
                                {punch.queuedOffline ? (
                                  <span className="text-amber-300">BUFFERED_OFFLINE</span>
                                ) : (
                                  <span className="text-emerald-300">{punch.syncStatus}</span>
                                )}
                              </td>
                              <td className="py-2 px-3 font-mono text-[11px] text-slate-400 truncate max-w-[200px]">
                                {punch.idempotencyKey}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: LOCAL BRANCH BRIDGE SYNC & OFFLINE QUEUE */}
          {activeTab === 'bridges' && (
            <div className="space-y-5">
              {usePreviewSandbox && (
                <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-slate-900 border border-slate-800 rounded-xl text-xs">
                  <div className="text-slate-300">
                    Test duplicate punch suppression (same device + enrollment + timestamp idempotency key) or drop a branch bridge offline to observe timestamp preservation.
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      testDuplicatePunchIdempotencyInPreview({
                        companyId: currentUser.companyId,
                        timezone,
                      })
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-950/70 hover:bg-cyan-900/70 border border-cyan-800/70 text-cyan-200 font-semibold cursor-pointer"
                  >
                    <CopyCheck className="w-3.5 h-3.5" />
                    <span>Simulate Duplicate Punch</span>
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {filteredAgents.map((agent) => {
                  const isOnline = agent.status === 'ONLINE';
                  return (
                    <div
                      key={agent.id}
                      className="p-4 bg-slate-900 border border-slate-800 rounded-xl space-y-3"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-sm font-bold text-slate-100">{agent.agentName}</div>
                          <div className="text-xs text-slate-400">
                            {agent.branchName} · {agent.hostPlatform}
                          </div>
                        </div>
                        <span
                          className={`text-[10px] font-mono px-2 py-0.5 rounded border ${
                            isOnline
                              ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60'
                              : 'bg-amber-950/60 text-amber-300 border-amber-800/60'
                          }`}
                        >
                          {agent.status}
                        </span>
                      </div>

                      <div className="space-y-1 text-xs font-mono text-slate-300 pt-2 border-t border-slate-800">
                        <div className="flex justify-between">
                          <span className="text-slate-400">Offline Queue:</span>
                          <span className={agent.offlineQueueCount > 0 ? 'text-amber-300 font-bold' : ''}>
                            {agent.offlineQueueCount} punch(es)
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Duplicates Blocked:</span>
                          <span className="text-cyan-300">{agent.duplicatesBlockedToday}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Last Sync:</span>
                          <span>
                            {agent.lastSyncAt
                              ? formatDateTimeInTimezone(agent.lastSyncAt, timezone, {
                                  includeZoneAbbr: true,
                                })
                              : 'Never'}
                          </span>
                        </div>
                      </div>

                      {agent.lastError && (
                        <div className="p-2 rounded bg-amber-950/40 border border-amber-800/50 text-[11px] text-amber-200">
                          {agent.lastError}
                        </div>
                      )}

                      {usePreviewSandbox && (
                        <button
                          type="button"
                          onClick={() =>
                            togglePreviewBridgeOffline({
                              companyId: currentUser.companyId,
                              timezone,
                              agentId: agent.id,
                            })
                          }
                          className={`w-full py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer ${
                            isOnline
                              ? 'bg-slate-800 hover:bg-amber-950/60 text-slate-200 border-slate-700 hover:border-amber-700/70'
                              : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500'
                          }`}
                        >
                          {isOnline
                            ? 'Simulate Connectivity Drop'
                            : 'Reconnect & Auto-Flush Offline Queue'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Bridge Audit & Sync Events */}
              <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between text-xs font-semibold text-slate-200">
                  <span>Branch Biometric Audit &amp; Sync Events ({filteredLogs.length})</span>
                  <span className="text-[11px] font-mono text-slate-400">
                    Preserves original hardware punchTime UTC
                  </span>
                </div>
                {filteredLogs.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-400">
                    No persisted biometric sync or audit events recorded for this date and branch.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 bg-slate-900/95 text-[11px] text-slate-400 uppercase">
                          <th className="py-2.5 px-4">Original Punch Time</th>
                          <th className="py-2.5 px-4">Branch / Device</th>
                          <th className="py-2.5 px-4">Event</th>
                          <th className="py-2.5 px-4">Details</th>
                          <th className="py-2.5 px-4">Idempotency Key</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {filteredLogs.map((log) => (
                          <tr key={log.id} className="hover:bg-slate-800/30">
                            <td className="py-2.5 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                              {formatDateTimeInTimezone(log.punchTimeIso, timezone, {
                                includeSeconds: true,
                                includeZoneAbbr: true,
                              })}
                            </td>
                            <td className="py-2.5 px-4">
                              <div className="text-slate-200 font-medium">{log.branchName}</div>
                              <div className="text-[11px] text-slate-400">{log.deviceName}</div>
                            </td>
                            <td className="py-2.5 px-4 font-mono text-[11px]">
                              <span
                                className={
                                  log.severity === 'WARN'
                                    ? 'text-amber-300'
                                    : log.severity === 'ERROR'
                                    ? 'text-rose-400'
                                    : 'text-emerald-300'
                                }
                              >
                                {log.eventType}
                              </span>
                            </td>
                            <td className="py-2.5 px-4 text-slate-300">{log.message}</td>
                            <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400">
                              {log.idempotencyKey}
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

          {/* TAB 4: BRANCH-WISE ATTENDANCE REPORTS */}
          {activeTab === 'reports' && (
            <div className="space-y-4">
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-2">
                    <label htmlFor="branch-report-date" className="text-slate-400">
                      Report Date:
                    </label>
                    <input
                      id="branch-report-date"
                      type="date"
                      value={reportDate}
                      onChange={(e) => setReportDate(e.target.value)}
                      className="bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleExportBranchReportCsv}
                  disabled={filteredReports.length === 0}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Export Branch CSV</span>
                </button>
              </div>

              {filteredReports.length === 0 ? (
                <EmptyState
                  icon={<FileSpreadsheet className="w-7 h-7 text-indigo-400" />}
                  title="No Branch Attendance Report Rows"
                  description="No branches match the selected filter for this date."
                />
              ) : (
                <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 bg-slate-900/95 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                          <th className="py-3 px-4">Branch</th>
                          <th className="py-3 px-4 text-right">Assigned</th>
                          <th className="py-3 px-4 text-right">Online Now</th>
                          <th className="py-3 px-4 text-right">Checked In</th>
                          <th className="py-3 px-4 text-right">Checked Out</th>
                          <th className="py-3 px-4 text-right">Late</th>
                          <th className="py-3 px-4 text-right">Duplicates Blocked</th>
                          <th className="py-3 px-4 text-right">Offline Queued</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70 font-mono tabular-nums">
                        {filteredReports.map((row) => (
                          <tr key={row.branchId} className="hover:bg-slate-800/30">
                            <td className="py-3 px-4 font-sans">
                              <div className="font-semibold text-slate-100">{row.branchName}</div>
                              <div className="text-[11px] font-mono text-indigo-300">
                                {row.branchCode} · {row.reportDate}
                              </div>
                            </td>
                            <td className="py-3 px-4 text-right text-slate-200">
                              {row.totalAssignedEmployees}
                            </td>
                            <td className="py-3 px-4 text-right font-bold text-emerald-400">
                              {row.currentlyOnlineCount}
                            </td>
                            <td className="py-3 px-4 text-right text-slate-200">
                              {row.checkedInTodayCount}
                            </td>
                            <td className="py-3 px-4 text-right text-slate-300">
                              {row.checkedOutCount}
                            </td>
                            <td className="py-3 px-4 text-right text-amber-300">
                              {row.lateCount}
                            </td>
                            <td className="py-3 px-4 text-right text-cyan-300">
                              {row.duplicatesSuppressedCount}
                            </td>
                            <td className="py-3 px-4 text-right text-amber-300">
                              {row.offlineQueuedCount}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* MODAL: ADD BRANCH */}
      {isBranchModalOpen && canAddBranch && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-md p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">
                {usePreviewSandbox ? 'Add Company Branch (Preview)' : 'Add Company Branch'}
              </h3>
              <button
                type="button"
                aria-label="Close Add Branch modal"
                onClick={() => setIsBranchModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateBranch} className="space-y-3 text-xs">
              <div>
                <label htmlFor="mb-branch-code" className="block text-slate-300 font-medium mb-1">
                  Branch Code
                </label>
                <input
                  id="mb-branch-code"
                  type="text"
                  value={branchCode}
                  onChange={(e) => setBranchCode(e.target.value)}
                  placeholder="e.g. HYD-01"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label htmlFor="mb-branch-name" className="block text-slate-300 font-medium mb-1">
                  Branch Name
                </label>
                <input
                  id="mb-branch-name"
                  type="text"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="e.g. Hyderabad Tech Hub"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label htmlFor="mb-branch-city" className="block text-slate-300 font-medium mb-1">
                  City
                </label>
                <input
                  id="mb-branch-city"
                  type="text"
                  value={branchCity}
                  onChange={(e) => setBranchCity(e.target.value)}
                  placeholder="e.g. Hyderabad"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>
              <div>
                <label htmlFor="mb-branch-address" className="block text-slate-300 font-medium mb-1">
                  Address (Optional)
                </label>
                <input
                  id="mb-branch-address"
                  type="text"
                  value={branchAddress}
                  onChange={(e) => setBranchAddress(e.target.value)}
                  placeholder="Street / Campus"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                />
              </div>

              {branchFormError && (
                <div className="p-2.5 bg-red-950/50 border border-red-800/70 rounded-lg text-red-200">
                  {branchFormError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsBranchModalOpen(false)}
                  className="px-3.5 py-2 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold cursor-pointer"
                >
                  Create Branch
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: REGISTER MULTI-MODEL BIOMETRIC DEVICE */}
      {isDeviceModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-100">
                Register Biometric Device (Configurable Protocol)
              </h3>
              <button
                type="button"
                aria-label="Close Register Device modal"
                onClick={() => setIsDeviceModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateDevice} className="space-y-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="mb-dev-branch" className="block text-slate-300 font-medium mb-1">
                    Assign Branch
                  </label>
                  <select
                    id="mb-dev-branch"
                    aria-label="Assign Branch"
                    value={devBranchId}
                    onChange={(e) => setDevBranchId(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                  >
                    {!usePreviewSandbox && <option value="">Unassigned (Main Location)</option>}
                    {assignableBranches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.code} · {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="mb-dev-code" className="block text-slate-300 font-medium mb-1">
                    Device Code
                  </label>
                  <input
                    id="mb-dev-code"
                    type="text"
                    value={devCode}
                    onChange={(e) => setDevCode(e.target.value)}
                    placeholder="e.g. DEV-HYD-01"
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="mb-dev-protocol" className="block text-slate-300 font-medium mb-1">
                  Hardware Protocol Adapter
                </label>
                <select
                  id="mb-dev-protocol"
                  aria-label="Hardware Protocol Adapter"
                  value={devProtocol}
                  onChange={(e) => handleProtocolChange(e.target.value as BiometricProtocolType)}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  {BIOMETRIC_PROTOCOL_CATALOG.map((opt) => (
                    <option key={opt.protocol} value={opt.protocol}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <div className="text-[11px] text-slate-400 mt-1">
                  {getProtocolLabel(devProtocol)}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="mb-dev-name" className="block text-slate-300 font-medium mb-1">
                    Device Name
                  </label>
                  <input
                    id="mb-dev-name"
                    type="text"
                    value={devName}
                    onChange={(e) => setDevName(e.target.value)}
                    placeholder="e.g. East Gate SpeedFace"
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="mb-dev-serial" className="block text-slate-300 font-medium mb-1">
                    Serial Number
                  </label>
                  <input
                    id="mb-dev-serial"
                    type="text"
                    value={devSerial}
                    onChange={(e) => setDevSerial(e.target.value)}
                    placeholder="e.g. ZK99012883"
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="mb-dev-manufacturer" className="block text-slate-300 font-medium mb-1">
                    Manufacturer
                  </label>
                  <input
                    id="mb-dev-manufacturer"
                    type="text"
                    value={devManufacturer}
                    onChange={(e) => setDevManufacturer(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="mb-dev-model" className="block text-slate-300 font-medium mb-1">
                    Model
                  </label>
                  <input
                    id="mb-dev-model"
                    type="text"
                    value={devModel}
                    onChange={(e) => setDevModel(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="mb-dev-host" className="block text-slate-300 font-medium mb-1">
                    LAN Host / IP
                  </label>
                  <input
                    id="mb-dev-host"
                    type="text"
                    value={devHost}
                    onChange={(e) => setDevHost(e.target.value)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label htmlFor="mb-dev-port" className="block text-slate-300 font-medium mb-1">
                    Port
                  </label>
                  <input
                    id="mb-dev-port"
                    type="number"
                    value={devPort}
                    onChange={(e) => setDevPort(parseInt(e.target.value, 10) || 4370)}
                    className="w-full bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              {deviceFormError && (
                <div className="p-2.5 bg-red-950/50 border border-red-800/70 rounded-lg text-red-200">
                  {deviceFormError}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsDeviceModalOpen(false)}
                  className="px-3.5 py-2 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-semibold cursor-pointer"
                >
                  Register Device
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
