import { api } from './api.ts';
import {
  addCalendarDaysToDateStr,
  formatDateInTimezone,
  getEffectiveTimeZone,
} from '../../shared/timezone.ts';
import type {
  AttendanceItem,
  BiometricProtocolType,
  BiometricTerminalItem,
  BranchAttendanceReportRow,
  BranchBridgeAgentItem,
  BranchBridgeSyncLogItem,
  CompanyBranchItem,
  DevicePunchHistoryItem,
  EmployeeItem,
  MultiBranchBiometricDevice,
  OnlineEmployeeItem,
  PunchInOutMode,
  RawPunchLogItem,
} from '../../shared/types.ts';

export interface BiometricProtocolOption {
  protocol: BiometricProtocolType;
  label: string;
  manufacturer: string;
  defaultModel: string;
  defaultPort: number;
  transportSummary: string;
}

export const BIOMETRIC_PROTOCOL_CATALOG: ReadonlyArray<BiometricProtocolOption> = [
  {
    protocol: 'ZKTECO_TCP_4370',
    label: 'eSSL / ZKTeco Standalone TCP Pull (Port 4370)',
    manufacturer: 'eSSL / ZKTeco',
    defaultModel: 'eSSL-X2008',
    defaultPort: 4370,
    transportSummary: 'LAN TCP pull via Local Branch Bridge -> HTTPS push to CoreERP',
  },
  {
    protocol: 'ZKTECO_ADMS_HTTP',
    label: 'ZKTeco Push / ADMS HTTP',
    manufacturer: 'ZKTeco',
    defaultModel: 'ZKTeco-SpeedFace-V5L',
    defaultPort: 8081,
    transportSummary: 'Device HTTP iClock push -> Local Branch Bridge -> HTTPS to CoreERP',
  },
  {
    protocol: 'HIKVISION_ISAPI',
    label: 'Hikvision ISAPI Access Control',
    manufacturer: 'Hikvision',
    defaultModel: 'DS-K1T671M',
    defaultPort: 443,
    transportSummary: 'ISAPI event stream -> Local Branch Bridge -> HTTPS to CoreERP',
  },
  {
    protocol: 'ANVIZ_CROSSCHEX',
    label: 'Anviz CrossChex SDK / Cloud Bridge',
    manufacturer: 'Anviz',
    defaultModel: 'Anviz-C2-Pro',
    defaultPort: 5010,
    transportSummary: 'CrossChex LAN collector -> Local Branch Bridge -> HTTPS to CoreERP',
  },
  {
    protocol: 'SUPREMA_BIOSTAR',
    label: 'Suprema BioStar 2 REST Adapter',
    manufacturer: 'Suprema',
    defaultModel: 'BioStation-2a',
    defaultPort: 443,
    transportSummary: 'BioStar webhook/poll -> Local Branch Bridge -> HTTPS to CoreERP',
  },
  {
    protocol: 'CUSTOM_BRIDGE_HTTPS',
    label: 'Generic Hardware Bridge (HTTPS Webhook)',
    manufacturer: 'Custom Vendor',
    defaultModel: 'Generic-Biometric-Terminal',
    defaultPort: 8443,
    transportSummary: 'Vendor-agnostic Local Branch Bridge -> HTTPS to CoreERP',
  },
];

export interface MultiBranchBiometricSnapshot {
  companyId: string;
  isPreviewDataset: boolean;
  branches: CompanyBranchItem[];
  devices: MultiBranchBiometricDevice[];
  bridgeAgents: BranchBridgeAgentItem[];
  syncLogs: BranchBridgeSyncLogItem[];
  punchHistory: DevicePunchHistoryItem[];
  onlineEmployees: OnlineEmployeeItem[];
  attendanceReports: BranchAttendanceReportRow[];
  offlinePreviewEmployees: Array<{
    employeeId: string;
    employeeCode: string;
    fullName: string;
    phone: string | null;
    photoUrl: string | null;
    departmentName: string | null;
    designationName: string | null;
    branchId: string;
    branchName: string;
    deviceId: string;
  }>;
  loadedAtIso: string;
}

/**
 * Normalizes a terminal's configured `location` string into a deterministic branch key/name
 * while backend branch master tables are pending.
 */
export function resolveLiveBranchKey(location: string | null | undefined): {
  branchId: string;
  branchCode: string;
  branchName: string;
} {
  const cleanName = (location || '').trim() || 'Main / Unassigned Branch';
  const slug = cleanName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'main';
  const code = slug.slice(0, 8).toUpperCase();
  return {
    branchId: `live-branch-${slug}`,
    branchCode: code,
    branchName: cleanName,
  };
}

/**
 * Derives currently checked-in employees STRICTLY from biometric attendance records and
 * biometric punches (never from ERP user login/session timestamps).
 *
 * Rules:
 * - Strict company-level isolation (`emp.companyId === companyId`, `att.companyId === companyId`).
 * - An employee is considered currently checked in ONLY if their latest open biometric
 *   interval/attendance record for `targetWorkDate` has a `checkIn` without a matching `checkOut`
 *   and `source === 'BIOMETRIC'`.
 * - Once a biometric Check-Out completes (populating `checkOut` or closing all open intervals),
 *   the employee is immediately excluded.
 */
export function deriveOnlineEmployeesFromRecords(params: {
  companyId: string;
  employees: EmployeeItem[];
  attendances: AttendanceItem[];
  terminals: BiometricTerminalItem[];
  rawPunches?: RawPunchLogItem[];
  targetWorkDate: string;
  lookbackWorkDates?: string[];
}): OnlineEmployeeItem[] {
  const {
    companyId,
    employees,
    attendances,
    terminals,
    rawPunches = [],
    targetWorkDate,
    lookbackWorkDates,
  } = params;

  const allowedWorkDates = new Set<string>(
    lookbackWorkDates && lookbackWorkDates.length > 0
      ? lookbackWorkDates
      : [addCalendarDaysToDateStr(targetWorkDate, -1), targetWorkDate]
  );

  const terminalById = new Map<string, BiometricTerminalItem>();
  for (const term of terminals) {
    if (term.companyId === companyId) {
      terminalById.set(term.id, term);
    }
  }

  const employeeById = new Map<string, EmployeeItem>();
  for (const emp of employees) {
    if (emp.companyId === companyId && emp.status === 'ACTIVE') {
      employeeById.set(emp.id, emp);
    }
  }

  // Group processed raw biometric punches across the window by employeeId to resolve device/branch & latest mode
  const latestPunchByEmployeeId = new Map<string, RawPunchLogItem>();
  const latestCheckInByEmployeeId = new Map<string, RawPunchLogItem>();
  for (const punch of rawPunches) {
    if (punch.companyId !== companyId || !punch.matchedEmployeeId) continue;
    if (punch.syncStatus === 'IGNORED' || punch.syncStatus === 'ERROR') continue;
    const prevLatest = latestPunchByEmployeeId.get(punch.matchedEmployeeId);
    if (!prevLatest || new Date(punch.punchTime).getTime() >= new Date(prevLatest.punchTime).getTime()) {
      latestPunchByEmployeeId.set(punch.matchedEmployeeId, punch);
    }
    const effectiveMode: PunchInOutMode = punch.attendanceDirection ?? punch.inOutMode;
    if (effectiveMode === 'CHECK_IN' || effectiveMode === 'BREAK_IN') {
      const prevIn = latestCheckInByEmployeeId.get(punch.matchedEmployeeId);
      if (!prevIn || new Date(punch.punchTime).getTime() >= new Date(prevIn.punchTime).getTime()) {
        latestCheckInByEmployeeId.set(punch.matchedEmployeeId, punch);
      }
    }
  }

  const onlineByEmployeeId = new Map<string, OnlineEmployeeItem>();

  // Evaluate newer dates first so an employee's latest open session wins without duplicates
  const sortedAttendances = [...attendances].sort((a, b) =>
    b.workDate.localeCompare(a.workDate)
  );

  for (const att of sortedAttendances) {
    if (att.companyId !== companyId) continue;
    if (att.source !== 'BIOMETRIC') continue;

    const attDate = att.workDate.split('T')[0];
    if (!allowedWorkDates.has(attDate)) continue;

    const emp = employeeById.get(att.employeeId);
    if (!emp || onlineByEmployeeId.has(emp.id)) continue;

    // Check open intervals first if intervals exist; otherwise fallback to top-level checkIn/checkOut
    let activeCheckInIso: string | null = null;
    if (Array.isArray(att.intervals) && att.intervals.length > 0) {
      const sortedIntervals = [...att.intervals].sort((a, b) => a.sequence - b.sequence);
      const openInterval = [...sortedIntervals]
        .reverse()
        .find((iv) => Boolean(iv.checkIn) && !iv.checkOut);
      if (openInterval?.checkIn) {
        activeCheckInIso = openInterval.checkIn;
      }
    } else if (att.checkIn && !att.checkOut) {
      activeCheckInIso = att.checkIn;
    }

    // If raw punches exist and explicitly show a newer CHECK_OUT after activeCheckInIso, exclude
    const latestRaw = latestPunchByEmployeeId.get(emp.id);
    if (activeCheckInIso && latestRaw) {
      const latestMode: PunchInOutMode = latestRaw.attendanceDirection ?? latestRaw.inOutMode;
      const latestTs = new Date(latestRaw.punchTime).getTime();
      const checkInTs = new Date(activeCheckInIso).getTime();
      if (latestMode === 'CHECK_OUT' && latestTs >= checkInTs) {
        activeCheckInIso = null;
      }
    }

    if (!activeCheckInIso) continue;

    const checkInPunch = latestCheckInByEmployeeId.get(emp.id) || latestRaw;
    const mappedTerminalId =
      checkInPunch?.terminalId || emp.biometricMappings?.find((m) => m.isActive)?.terminalId || '';
    const terminal = mappedTerminalId ? terminalById.get(mappedTerminalId) : undefined;
    const fallbackBranchMeta = resolveLiveBranchKey(terminal?.location);
    const branchId = terminal?.branchId || emp.branchId || fallbackBranchMeta.branchId;
    const branchName = terminal?.branchName || emp.branchName || fallbackBranchMeta.branchName;

    onlineByEmployeeId.set(emp.id, {
      employeeId: emp.id,
      companyId,
      employeeCode: emp.employeeCode,
      fullName: emp.fullName,
      photoUrl: emp.photoUrl ?? null,
      phone: emp.phone ?? null,
      departmentName: emp.departmentName ?? null,
      designationName: emp.designationName ?? null,
      branchId,
      branchName,
      deviceId: terminal?.id || mappedTerminalId || 'biometric-device',
      deviceName: terminal?.name || checkInPunch?.terminalName || 'Registered Biometric Terminal',
      deviceModel: terminal?.terminalModel || 'Biometric Terminal',
      workDate: attDate,
      checkInTime: activeCheckInIso,
      lastPunchTime: latestRaw?.punchTime || activeCheckInIso,
      source: 'BIOMETRIC',
      sourceOrigin: 'LIVE_API',
    });
  }

  return Array.from(onlineByEmployeeId.values()).sort(
    (a, b) => new Date(b.checkInTime).getTime() - new Date(a.checkInTime).getTime()
  );
}

/**
 * Fetches live currently checked-in biometric employees from the dedicated backend
 * /api/attendance/online endpoint (no 100-row cap, supports overnight shifts, requires ATTENDANCE:VIEW).
 */
export async function fetchLiveOnlineEmployees(params: {
  companyId: string;
  branchId?: string;
}): Promise<{
  branches: CompanyBranchItem[];
  onlineEmployees: OnlineEmployeeItem[];
  loadedAtIso: string;
}> {
  const res = await api.getOnlineEmployees({ branchId: params.branchId });
  return {
    branches: res.branches.filter((b) => b.companyId === params.companyId),
    onlineEmployees: res.items.filter((e) => e.companyId === params.companyId && e.source === 'BIOMETRIC'),
    loadedAtIso: res.loadedAtIso,
  };
}

/**
 * Fetches real persisted multi-branch biometric summary, terminals, bridges, sync logs,
 * punch history, branch attendance reports, and live online employees from backend Option A APIs.
 */
export async function fetchLiveBiometricSnapshot(params: {
  companyId: string;
  timezone?: string | null;
  reportDate?: string;
}): Promise<MultiBranchBiometricSnapshot> {
  const { companyId, timezone } = params;
  const effectiveTz = getEffectiveTimeZone(timezone);
  const reportDate = params.reportDate || formatDateInTimezone(new Date(), effectiveTz);

  const summary = await api.getMultiBranchSummary({ reportDate });

  return {
    companyId: summary.companyId || companyId,
    isPreviewDataset: false,
    branches: summary.branches.filter((b) => b.companyId === companyId),
    devices: summary.devices.filter((d) => d.companyId === companyId),
    bridgeAgents: summary.bridgeAgents.filter((a) => a.companyId === companyId),
    syncLogs: summary.syncLogs.filter((l) => l.companyId === companyId),
    punchHistory: summary.punchHistory.filter((p) => p.companyId === companyId),
    onlineEmployees: summary.onlineEmployees.filter(
      (e) => e.companyId === companyId && e.source === 'BIOMETRIC'
    ),
    attendanceReports: summary.attendanceReports,
    offlinePreviewEmployees: [],
    loadedAtIso: summary.loadedAtIso,
  };
}

// ============================================================================
// ISOLATED IN-MEMORY PREVIEW SANDBOX (ZERO DATABASE / BACKEND MUTATIONS)
// ============================================================================

interface SandboxEmployeeRosterItem {
  employeeId: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  photoUrl: string | null;
  phone: string | null;
  departmentName: string;
  designationName: string;
  branchId: string;
  deviceId: string;
  enrollmentId: string;
  lateFlag: boolean;
}

interface SandboxCompanyState {
  companyId: string;
  timezone: string;
  branches: CompanyBranchItem[];
  devices: MultiBranchBiometricDevice[];
  bridgeAgents: BranchBridgeAgentItem[];
  roster: SandboxEmployeeRosterItem[];
  punchHistory: DevicePunchHistoryItem[];
  syncLogs: BranchBridgeSyncLogItem[];
  duplicatesSuppressedByBranch: Record<string, number>;
}

const sandboxByCompany = new Map<string, SandboxCompanyState>();
const sandboxListeners = new Set<() => void>();

function notifySandboxListeners() {
  for (const listener of sandboxListeners) {
    listener();
  }
}

export function subscribeMultiBranchPreview(listener: () => void): () => void {
  sandboxListeners.add(listener);
  return () => {
    sandboxListeners.delete(listener);
  };
}

function makeAvatarDataUri(initials: string, bgHex: string): string {
  // Using PNG/SVG-free canvas-independent clean monochrome/tinted fallback via null is preferred,
  // or deterministic URL-free null so initials + verified remote URL tests both work cleanly.
  void initials;
  void bgHex;
  return '';
}

function seedCompanySandbox(companyId: string, timezone: string): SandboxCompanyState {
  const now = Date.now();
  const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();

  const b1 = `${companyId}::branch-hq`;
  const b2 = `${companyId}::branch-wh`;
  const b3 = `${companyId}::branch-reg`;

  const branches: CompanyBranchItem[] = [
    {
      id: b1,
      companyId,
      code: 'BLR-HQ',
      name: 'Bengaluru Head Office',
      city: 'Bengaluru',
      timezone,
      address: 'MG Road Corporate Tower, Floor 4',
      isHeadquarters: true,
      isActive: true,
      createdAt: minutesAgo(60 * 24 * 30),
    },
    {
      id: b2,
      companyId,
      code: 'MUM-HUB',
      name: 'Mumbai Logistics Hub',
      city: 'Mumbai',
      timezone,
      address: 'Bhiwandi Warehouse Park, Gate 2',
      isHeadquarters: false,
      isActive: true,
      createdAt: minutesAgo(60 * 24 * 20),
    },
    {
      id: b3,
      companyId,
      code: 'DEL-REG',
      name: 'Delhi Regional Branch',
      city: 'New Delhi',
      timezone,
      address: 'Connaught Place Commercial Block B',
      isHeadquarters: false,
      isActive: true,
      createdAt: minutesAgo(60 * 24 * 12),
    },
  ];

  const dev1 = `${companyId}::dev-blr-x2008`;
  const dev2 = `${companyId}::dev-blr-hik`;
  const dev3 = `${companyId}::dev-mum-zk`;
  const dev4 = `${companyId}::dev-mum-anviz`;
  const dev5 = `${companyId}::dev-del-suprema`;

  const ag1 = `${companyId}::agent-blr`;
  const ag2 = `${companyId}::agent-mum`;
  const ag3 = `${companyId}::agent-del`;

  const devices: MultiBranchBiometricDevice[] = [
    {
      id: dev1,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceCode: 'DEV-BLR-01',
      name: 'HQ Main Lobby X2008',
      manufacturer: 'eSSL',
      model: 'eSSL-X2008',
      serialNumber: 'NFZ8252800275',
      protocol: 'ZKTECO_TCP_4370',
      host: '192.168.1.201',
      port: 4370,
      bridgeAgentId: ag1,
      bridgeHost: 'BLR-BRIDGE-WIN01',
      connectionStatus: 'ONLINE',
      lastHeartbeatAt: minutesAgo(1),
      lastSyncAt: minutesAgo(2),
      firmwareVersion: 'ZLM60_TFT VX10.0',
      enrolledUserCount: 48,
      isActive: true,
      notes: 'Primary reception fingerprint terminal',
      sourceOrigin: 'PREVIEW_SANDBOX',
    },
    {
      id: dev2,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceCode: 'DEV-BLR-02',
      name: 'HQ Server Room Face Terminal',
      manufacturer: 'Hikvision',
      model: 'DS-K1T671M',
      protocol: 'HIKVISION_ISAPI',
      serialNumber: 'HKV994120083',
      host: '192.168.1.215',
      port: 443,
      bridgeAgentId: ag1,
      bridgeHost: 'BLR-BRIDGE-WIN01',
      connectionStatus: 'ONLINE',
      lastHeartbeatAt: minutesAgo(1),
      lastSyncAt: minutesAgo(4),
      firmwareVersion: 'ISAPI v3.4.2',
      enrolledUserCount: 22,
      isActive: true,
      notes: 'Face + card access gate',
      sourceOrigin: 'PREVIEW_SANDBOX',
    },
    {
      id: dev3,
      companyId,
      branchId: b2,
      branchName: 'Mumbai Logistics Hub',
      deviceCode: 'DEV-MUM-01',
      name: 'Warehouse Loading Bay ADMS',
      manufacturer: 'ZKTeco',
      model: 'ZKTeco-SpeedFace-V5L',
      serialNumber: 'ZK8820194412',
      protocol: 'ZKTECO_ADMS_HTTP',
      host: '10.20.4.50',
      port: 8081,
      bridgeAgentId: ag2,
      bridgeHost: 'MUM-BRIDGE-LNX02',
      connectionStatus: 'ONLINE',
      lastHeartbeatAt: minutesAgo(2),
      lastSyncAt: minutesAgo(5),
      firmwareVersion: 'ADMS Push 2.4.1',
      enrolledUserCount: 64,
      isActive: true,
      notes: 'Shift dispatch entry terminal',
      sourceOrigin: 'PREVIEW_SANDBOX',
    },
    {
      id: dev4,
      companyId,
      branchId: b2,
      branchName: 'Mumbai Logistics Hub',
      deviceCode: 'DEV-MUM-02',
      name: 'Cold Storage Gate Anviz',
      manufacturer: 'Anviz',
      model: 'Anviz-C2-Pro',
      serialNumber: 'ANV44201988',
      protocol: 'ANVIZ_CROSSCHEX',
      host: '10.20.4.55',
      port: 5010,
      bridgeAgentId: ag2,
      bridgeHost: 'MUM-BRIDGE-LNX02',
      connectionStatus: 'OFFLINE',
      lastHeartbeatAt: minutesAgo(28),
      lastSyncAt: minutesAgo(35),
      firmwareVersion: 'CrossChex 4.3',
      enrolledUserCount: 19,
      isActive: true,
      notes: 'Temporarily buffering punches on local branch bridge',
      sourceOrigin: 'PREVIEW_SANDBOX',
    },
    {
      id: dev5,
      companyId,
      branchId: b3,
      branchName: 'Delhi Regional Branch',
      deviceCode: 'DEV-DEL-01',
      name: 'Delhi Floor 2 Suprema',
      manufacturer: 'Suprema',
      model: 'BioStation-2a',
      serialNumber: 'SUP771209331',
      protocol: 'SUPREMA_BIOSTAR',
      host: '172.16.8.18',
      port: 443,
      bridgeAgentId: ag3,
      bridgeHost: 'DEL-BRIDGE-WINSRV',
      connectionStatus: 'ONLINE',
      lastHeartbeatAt: minutesAgo(1),
      lastSyncAt: minutesAgo(3),
      firmwareVersion: 'BioStar2 v2.9',
      enrolledUserCount: 31,
      isActive: true,
      notes: 'Regional sales & operations attendance gate',
      sourceOrigin: 'PREVIEW_SANDBOX',
    },
  ];

  const bridgeAgents: BranchBridgeAgentItem[] = [
    {
      id: ag1,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      agentName: 'BLR-BRIDGE-WIN01',
      hostPlatform: 'Windows Local',
      endpointUrl: 'https://erp.company.internal/api/biometric/punches',
      transportSecurity: 'HTTPS_TLS_1_3',
      status: 'ONLINE',
      offlineQueueCount: 0,
      lastSyncAt: minutesAgo(2),
      lastRetryAt: null,
      duplicatesBlockedToday: 2,
      lastError: null,
    },
    {
      id: ag2,
      companyId,
      branchId: b2,
      branchName: 'Mumbai Logistics Hub',
      agentName: 'MUM-BRIDGE-LNX02',
      hostPlatform: 'Linux VPS',
      endpointUrl: 'https://erp.company.internal/api/biometric/punches',
      transportSecurity: 'HTTPS_TLS_1_3',
      status: 'ONLINE',
      offlineQueueCount: 0,
      lastSyncAt: minutesAgo(5),
      lastRetryAt: minutesAgo(18),
      duplicatesBlockedToday: 1,
      lastError: null,
    },
    {
      id: ag3,
      companyId,
      branchId: b3,
      branchName: 'Delhi Regional Branch',
      agentName: 'DEL-BRIDGE-WINSRV',
      hostPlatform: 'Windows Server',
      endpointUrl: 'https://erp.company.internal/api/biometric/punches',
      transportSecurity: 'HTTPS_TLS_1_3',
      status: 'ONLINE',
      offlineQueueCount: 0,
      lastSyncAt: minutesAgo(3),
      lastRetryAt: null,
      duplicatesBlockedToday: 0,
      lastError: null,
    },
  ];

  const roster: SandboxEmployeeRosterItem[] = [
    {
      employeeId: `${companyId}::emp-101`,
      companyId,
      employeeCode: 'EMP-101',
      fullName: 'Aarav Nair',
      photoUrl: null,
      phone: '+91 98450 11223',
      departmentName: 'Operations',
      designationName: 'Operations Lead',
      branchId: b1,
      deviceId: dev1,
      enrollmentId: '101',
      lateFlag: false,
    },
    {
      employeeId: `${companyId}::emp-102`,
      companyId,
      employeeCode: 'EMP-102',
      fullName: 'Meera Kulkarni',
      photoUrl: null,
      phone: '+91 98801 44556',
      departmentName: 'Finance & Accounts',
      designationName: 'Senior Accountant',
      branchId: b1,
      deviceId: dev2,
      enrollmentId: '102',
      lateFlag: false,
    },
    {
      employeeId: `${companyId}::emp-103`,
      companyId,
      employeeCode: 'EMP-103',
      fullName: 'Rohan Deshmukh',
      photoUrl: null,
      phone: '+91 98204 77889',
      departmentName: 'Supply Chain',
      designationName: 'Warehouse Supervisor',
      branchId: b2,
      deviceId: dev3,
      enrollmentId: '204',
      lateFlag: true,
    },
    {
      employeeId: `${companyId}::emp-104`,
      companyId,
      employeeCode: 'EMP-104',
      fullName: 'Farhan Siddiqui',
      photoUrl: null,
      phone: null, // Intentionally unassigned to demonstrate Call button omission
      departmentName: 'Dispatch',
      designationName: 'Inventory Coordinator',
      branchId: b2,
      deviceId: dev3,
      enrollmentId: '209',
      lateFlag: false,
    },
    {
      employeeId: `${companyId}::emp-105`,
      companyId,
      employeeCode: 'EMP-105',
      fullName: 'Ananya Verma',
      photoUrl: null,
      phone: '+91 98111 33445',
      departmentName: 'Regional Sales',
      designationName: 'Regional Manager',
      branchId: b3,
      deviceId: dev5,
      enrollmentId: '305',
      lateFlag: false,
    },
    {
      employeeId: `${companyId}::emp-106`,
      companyId,
      employeeCode: 'EMP-106',
      fullName: 'Vikram Menon',
      photoUrl: null,
      phone: '+91 99002 55667',
      departmentName: 'IT Infrastructure',
      designationName: 'Systems Engineer',
      branchId: b1,
      deviceId: dev1,
      enrollmentId: '106',
      lateFlag: false,
    },
  ];

  // Initial biometric punch history: EMP-101, EMP-102, EMP-103, EMP-104, EMP-105 checked in;
  // EMP-106 checked in earlier and already checked out (so NOT online!).
  const punchHistory: DevicePunchHistoryItem[] = [
    {
      id: `${companyId}::p-1`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev1,
      deviceName: 'HQ Main Lobby X2008',
      employeeId: roster[0].employeeId,
      employeeCode: roster[0].employeeCode,
      employeeName: roster[0].fullName,
      userEnrollmentId: '101',
      punchTime: minutesAgo(145),
      inOutMode: 'CHECK_IN',
      verifyType: 'FINGERPRINT',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'NFZ8252800275:101:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-2`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev2,
      deviceName: 'HQ Server Room Face Terminal',
      employeeId: roster[1].employeeId,
      employeeCode: roster[1].employeeCode,
      employeeName: roster[1].fullName,
      userEnrollmentId: '102',
      punchTime: minutesAgo(120),
      inOutMode: 'CHECK_IN',
      verifyType: 'FACE',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'HKV994120083:102:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-3`,
      companyId,
      branchId: b2,
      branchName: 'Mumbai Logistics Hub',
      deviceId: dev3,
      deviceName: 'Warehouse Loading Bay ADMS',
      employeeId: roster[2].employeeId,
      employeeCode: roster[2].employeeCode,
      employeeName: roster[2].fullName,
      userEnrollmentId: '204',
      punchTime: minutesAgo(95),
      inOutMode: 'CHECK_IN',
      verifyType: 'FACE',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'ZK8820194412:204:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-4`,
      companyId,
      branchId: b2,
      branchName: 'Mumbai Logistics Hub',
      deviceId: dev3,
      deviceName: 'Warehouse Loading Bay ADMS',
      employeeId: roster[3].employeeId,
      employeeCode: roster[3].employeeCode,
      employeeName: roster[3].fullName,
      userEnrollmentId: '209',
      punchTime: minutesAgo(80),
      inOutMode: 'CHECK_IN',
      verifyType: 'CARD',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'ZK8820194412:209:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-5`,
      companyId,
      branchId: b3,
      branchName: 'Delhi Regional Branch',
      deviceId: dev5,
      deviceName: 'Delhi Floor 2 Suprema',
      employeeId: roster[4].employeeId,
      employeeCode: roster[4].employeeCode,
      employeeName: roster[4].fullName,
      userEnrollmentId: '305',
      punchTime: minutesAgo(62),
      inOutMode: 'CHECK_IN',
      verifyType: 'FINGERPRINT',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'SUP771209331:305:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-6a`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev1,
      deviceName: 'HQ Main Lobby X2008',
      employeeId: roster[5].employeeId,
      employeeCode: roster[5].employeeCode,
      employeeName: roster[5].fullName,
      userEnrollmentId: '106',
      punchTime: minutesAgo(260),
      inOutMode: 'CHECK_IN',
      verifyType: 'FINGERPRINT',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'NFZ8252800275:106:CHECK_IN:1',
    },
    {
      id: `${companyId}::p-6b`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev1,
      deviceName: 'HQ Main Lobby X2008',
      employeeId: roster[5].employeeId,
      employeeCode: roster[5].employeeCode,
      employeeName: roster[5].fullName,
      userEnrollmentId: '106',
      punchTime: minutesAgo(18),
      inOutMode: 'CHECK_OUT',
      verifyType: 'FINGERPRINT',
      syncStatus: 'PROCESSED',
      idempotencyKey: 'NFZ8252800275:106:CHECK_OUT:1',
    },
  ];

  const syncLogs: BranchBridgeSyncLogItem[] = [
    {
      id: `${companyId}::log-1`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev1,
      deviceName: 'HQ Main Lobby X2008',
      eventType: 'PUNCH_BATCH_SYNC',
      severity: 'INFO',
      punchTimeIso: minutesAgo(18),
      syncedAtIso: minutesAgo(17),
      message: 'Local bridge uploaded 1 check-out punch over TLS 1.3 HTTPS.',
      idempotencyKey: 'NFZ8252800275:106:CHECK_OUT:1',
      recordsSynced: 1,
      duplicatesSkipped: 0,
    },
    {
      id: `${companyId}::log-2`,
      companyId,
      branchId: b1,
      branchName: 'Bengaluru Head Office',
      deviceId: dev1,
      deviceName: 'HQ Main Lobby X2008',
      eventType: 'DUPLICATE_BLOCKED',
      severity: 'WARN',
      punchTimeIso: minutesAgo(40),
      syncedAtIso: minutesAgo(40),
      message: 'Duplicate rapid tap ignored safely using idempotencyKey.',
      idempotencyKey: 'NFZ8252800275:101:CHECK_IN:1',
      recordsSynced: 0,
      duplicatesSkipped: 2,
    },
    {
      id: `${companyId}::log-3`,
      companyId,
      branchId: b3,
      branchName: 'Delhi Regional Branch',
      deviceId: dev5,
      deviceName: 'Delhi Floor 2 Suprema',
      eventType: 'PUNCH_BATCH_SYNC',
      severity: 'INFO',
      punchTimeIso: minutesAgo(62),
      syncedAtIso: minutesAgo(61),
      message: 'Suprema BioStar collector forwarded regional attendance punch.',
      idempotencyKey: 'SUP771209331:305:CHECK_IN:1',
      recordsSynced: 1,
      duplicatesSkipped: 0,
    },
  ];

  void makeAvatarDataUri;

  return {
    companyId,
    timezone,
    branches,
    devices,
    bridgeAgents,
    roster,
    punchHistory,
    syncLogs,
    duplicatesSuppressedByBranch: {
      [b1]: 2,
      [b2]: 1,
      [b3]: 0,
    },
  };
}

function getOrCreateSandbox(companyId: string, timezone?: string | null): SandboxCompanyState {
  const effectiveTz = getEffectiveTimeZone(timezone);
  let state = sandboxByCompany.get(companyId);
  if (!state) {
    state = seedCompanySandbox(companyId, effectiveTz);
    sandboxByCompany.set(companyId, state);
  }
  return state;
}

function buildSandboxSnapshot(state: SandboxCompanyState, reportDateOverride?: string): MultiBranchBiometricSnapshot {
  const todayDate = reportDateOverride || formatDateInTimezone(new Date(), state.timezone);

  // Derive online employees strictly from biometric punchHistory (latest synced CHECK_IN without subsequent CHECK_OUT)
  const sortedPunches = [...state.punchHistory].sort(
    (a, b) => new Date(a.punchTime).getTime() - new Date(b.punchTime).getTime()
  );

  const openCheckInByEmp = new Map<string, DevicePunchHistoryItem>();
  const lastPunchByEmp = new Map<string, DevicePunchHistoryItem>();
  const checkedInTodayByBranch = new Map<string, Set<string>>();
  const checkedOutTodayByBranch = new Map<string, Set<string>>();

  for (const punch of sortedPunches) {
    if (!punch.employeeId || punch.queuedOffline || punch.syncStatus !== 'PROCESSED') continue;
    lastPunchByEmp.set(punch.employeeId, punch);
    const punchDate = formatDateInTimezone(punch.punchTime, state.timezone);
    if (punchDate === todayDate) {
      if (punch.inOutMode === 'CHECK_IN' || punch.inOutMode === 'BREAK_IN') {
        if (!checkedInTodayByBranch.has(punch.branchId)) {
          checkedInTodayByBranch.set(punch.branchId, new Set());
        }
        checkedInTodayByBranch.get(punch.branchId)!.add(punch.employeeId);
      } else if (punch.inOutMode === 'CHECK_OUT') {
        if (!checkedOutTodayByBranch.has(punch.branchId)) {
          checkedOutTodayByBranch.set(punch.branchId, new Set());
        }
        checkedOutTodayByBranch.get(punch.branchId)!.add(punch.employeeId);
      }
    }

    if (punch.inOutMode === 'CHECK_IN' || punch.inOutMode === 'BREAK_IN') {
      openCheckInByEmp.set(punch.employeeId, punch);
    } else if (punch.inOutMode === 'CHECK_OUT') {
      openCheckInByEmp.delete(punch.employeeId);
    }
  }

  const onlineEmployees: OnlineEmployeeItem[] = [];
  const offlinePreviewEmployees: MultiBranchBiometricSnapshot['offlinePreviewEmployees'] = [];

  for (const emp of state.roster) {
    if (emp.companyId !== state.companyId) continue;
    const openPunch = openCheckInByEmp.get(emp.employeeId);
    const branch = state.branches.find((b) => b.id === emp.branchId);
    const device = state.devices.find((d) => d.id === emp.deviceId);
    if (openPunch) {
      const lastPunch = lastPunchByEmp.get(emp.employeeId) || openPunch;
      const openDevice = state.devices.find((d) => d.id === openPunch.deviceId) || device;
      const openBranch = state.branches.find((b) => b.id === openPunch.branchId) || branch;
      onlineEmployees.push({
        employeeId: emp.employeeId,
        companyId: state.companyId,
        employeeCode: emp.employeeCode,
        fullName: emp.fullName,
        photoUrl: emp.photoUrl,
        phone: emp.phone,
        departmentName: emp.departmentName,
        designationName: emp.designationName,
        branchId: openBranch?.id || emp.branchId,
        branchName: openBranch?.name || openPunch.branchName,
        deviceId: openDevice?.id || openPunch.deviceId,
        deviceName: openDevice?.name || openPunch.deviceName,
        deviceModel: openDevice?.model || 'Biometric Terminal',
        workDate: formatDateInTimezone(openPunch.punchTime, state.timezone),
        checkInTime: openPunch.punchTime,
        lastPunchTime: lastPunch.punchTime,
        source: 'BIOMETRIC',
        sourceOrigin: 'PREVIEW_SANDBOX',
      });
    } else {
      offlinePreviewEmployees.push({
        employeeId: emp.employeeId,
        employeeCode: emp.employeeCode,
        fullName: emp.fullName,
        phone: emp.phone,
        photoUrl: emp.photoUrl,
        departmentName: emp.departmentName,
        designationName: emp.designationName,
        branchId: emp.branchId,
        branchName: branch?.name || 'Branch',
        deviceId: emp.deviceId,
      });
    }
  }

  onlineEmployees.sort(
    (a, b) => new Date(b.checkInTime).getTime() - new Date(a.checkInTime).getTime()
  );

  const attendanceReports: BranchAttendanceReportRow[] = state.branches.map((branch) => {
    const branchRoster = state.roster.filter((r) => r.branchId === branch.id);
    const branchOnline = onlineEmployees.filter((e) => e.branchId === branch.id).length;
    const branchAgent = state.bridgeAgents.find((a) => a.branchId === branch.id);
    const checkedInIds = checkedInTodayByBranch.get(branch.id);
    const checkedOutIds = checkedOutTodayByBranch.get(branch.id);
    const lateCount = branchRoster.filter(
      (r) => r.lateFlag && checkedInIds?.has(r.employeeId)
    ).length;

    return {
      branchId: branch.id,
      branchCode: branch.code,
      branchName: branch.name,
      reportDate: todayDate,
      totalAssignedEmployees: branchRoster.length,
      currentlyOnlineCount: branchOnline,
      checkedInTodayCount: checkedInIds?.size ?? 0,
      checkedOutCount: checkedOutIds?.size ?? 0,
      lateCount,
      duplicatesSuppressedCount: state.duplicatesSuppressedByBranch[branch.id] ?? 0,
      offlineQueuedCount: branchAgent?.offlineQueueCount ?? 0,
    };
  });

  return {
    companyId: state.companyId,
    isPreviewDataset: true,
    branches: [...state.branches],
    devices: [...state.devices],
    bridgeAgents: [...state.bridgeAgents],
    syncLogs: [...state.syncLogs],
    punchHistory: [...state.punchHistory].sort(
      (a, b) => new Date(b.punchTime).getTime() - new Date(a.punchTime).getTime()
    ),
    onlineEmployees,
    attendanceReports,
    offlinePreviewEmployees,
    loadedAtIso: new Date().toISOString(),
  };
}

export function getMultiBranchPreviewSnapshot(
  companyId: string,
  timezone?: string | null,
  reportDate?: string
): MultiBranchBiometricSnapshot {
  const state = getOrCreateSandbox(companyId, timezone);
  return buildSandboxSnapshot(state, reportDate);
}

export function resetMultiBranchPreviewSandbox(companyId: string, timezone?: string | null): void {
  sandboxByCompany.delete(companyId);
  getOrCreateSandbox(companyId, timezone);
  notifySandboxListeners();
}

export function simulatePreviewBiometricPunch(params: {
  companyId: string;
  timezone?: string | null;
  employeeId: string;
  inOutMode: 'CHECK_IN' | 'CHECK_OUT';
  deviceId?: string;
  punchTimeIso?: string;
}): void {
  const state = getOrCreateSandbox(params.companyId, params.timezone);
  const emp = state.roster.find((r) => r.employeeId === params.employeeId);
  if (!emp) return;

  const targetDevice =
    state.devices.find((d) => d.id === (params.deviceId || emp.deviceId)) || state.devices[0];
  if (!targetDevice) return;

  const agent = state.bridgeAgents.find((a) => a.branchId === targetDevice.branchId);
  const isOffline = agent?.status === 'OFFLINE' || agent?.status === 'BUFFERING';
  const punchTime = params.punchTimeIso || new Date().toISOString();
  const idempotencyKey = `${targetDevice.serialNumber}:${emp.enrollmentId}:${params.inOutMode}:${punchTime}`;

  // Duplicate idempotency check
  if (state.punchHistory.some((p) => p.idempotencyKey === idempotencyKey)) {
    state.duplicatesSuppressedByBranch[targetDevice.branchId] =
      (state.duplicatesSuppressedByBranch[targetDevice.branchId] ?? 0) + 1;
    if (agent) {
      agent.duplicatesBlockedToday += 1;
    }
    state.syncLogs.unshift({
      id: `${params.companyId}::log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      companyId: params.companyId,
      branchId: targetDevice.branchId,
      branchName: targetDevice.branchName,
      deviceId: targetDevice.id,
      deviceName: targetDevice.name,
      eventType: 'DUPLICATE_BLOCKED',
      severity: 'WARN',
      punchTimeIso: punchTime,
      syncedAtIso: new Date().toISOString(),
      message: `Duplicate ${params.inOutMode} suppressed for ${emp.fullName} (${emp.employeeCode}).`,
      idempotencyKey,
      recordsSynced: 0,
      duplicatesSkipped: 1,
    });
    notifySandboxListeners();
    return;
  }

  state.punchHistory.unshift({
    id: `${params.companyId}::punch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    companyId: params.companyId,
    branchId: targetDevice.branchId,
    branchName: targetDevice.branchName,
    deviceId: targetDevice.id,
    deviceName: targetDevice.name,
    employeeId: emp.employeeId,
    employeeCode: emp.employeeCode,
    employeeName: emp.fullName,
    userEnrollmentId: emp.enrollmentId,
    punchTime,
    inOutMode: params.inOutMode,
    verifyType: 'FINGERPRINT',
    syncStatus: isOffline ? 'PENDING' : 'PROCESSED',
    idempotencyKey,
    queuedOffline: isOffline,
  });

  if (isOffline && agent) {
    agent.status = 'BUFFERING';
    agent.offlineQueueCount += 1;
    state.syncLogs.unshift({
      id: `${params.companyId}::log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      companyId: params.companyId,
      branchId: targetDevice.branchId,
      branchName: targetDevice.branchName,
      deviceId: targetDevice.id,
      deviceName: targetDevice.name,
      eventType: 'BRIDGE_OFFLINE',
      severity: 'WARN',
      punchTimeIso: punchTime,
      syncedAtIso: null,
      message: `Bridge offline: buffered ${params.inOutMode} locally with original punch timestamp ${punchTime}.`,
      idempotencyKey,
      recordsSynced: 0,
      duplicatesSkipped: 0,
    });
  } else {
    const nowIso = new Date().toISOString();
    targetDevice.lastSyncAt = nowIso;
    if (agent) {
      agent.lastSyncAt = nowIso;
    }
    state.syncLogs.unshift({
      id: `${params.companyId}::log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      companyId: params.companyId,
      branchId: targetDevice.branchId,
      branchName: targetDevice.branchName,
      deviceId: targetDevice.id,
      deviceName: targetDevice.name,
      eventType: 'PUNCH_BATCH_SYNC',
      severity: 'INFO',
      punchTimeIso: punchTime,
      syncedAtIso: nowIso,
      message: `Synced ${params.inOutMode} for ${emp.fullName} (${emp.employeeCode}) from ${targetDevice.model}.`,
      idempotencyKey,
      recordsSynced: 1,
      duplicatesSkipped: 0,
    });
  }

  notifySandboxListeners();
}

export function addPreviewBranch(params: {
  companyId: string;
  timezone?: string | null;
  code: string;
  name: string;
  city: string;
  address?: string | null;
}): CompanyBranchItem {
  const state = getOrCreateSandbox(params.companyId, params.timezone);
  const branchId = `${params.companyId}::branch-${Date.now()}`;
  const cleanCode = params.code.trim().toUpperCase();
  const branch: CompanyBranchItem = {
    id: branchId,
    companyId: params.companyId,
    code: cleanCode,
    name: params.name.trim(),
    city: params.city.trim(),
    timezone: getEffectiveTimeZone(params.timezone),
    address: params.address?.trim() || null,
    isHeadquarters: false,
    isActive: true,
    createdAt: new Date().toISOString(),
  };
  state.branches.push(branch);
  state.bridgeAgents.push({
    id: `${params.companyId}::agent-${Date.now()}`,
    companyId: params.companyId,
    branchId,
    branchName: branch.name,
    agentName: `${cleanCode}-BRIDGE-01`,
    hostPlatform: 'Linux VPS',
    endpointUrl: 'https://erp.company.internal/api/biometric/punches',
    transportSecurity: 'HTTPS_TLS_1_3',
    status: 'ONLINE',
    offlineQueueCount: 0,
    lastSyncAt: null,
    lastRetryAt: null,
    duplicatesBlockedToday: 0,
    lastError: null,
  });
  state.duplicatesSuppressedByBranch[branchId] = 0;
  notifySandboxListeners();
  return branch;
}

export function addPreviewBiometricDevice(params: {
  companyId: string;
  timezone?: string | null;
  branchId: string;
  deviceCode: string;
  name: string;
  manufacturer: string;
  model: string;
  serialNumber: string;
  protocol: BiometricProtocolType;
  host: string;
  port: number;
  notes?: string | null;
}): MultiBranchBiometricDevice {
  const state = getOrCreateSandbox(params.companyId, params.timezone);
  const branch = state.branches.find((b) => b.id === params.branchId) || state.branches[0];
  const agent = state.bridgeAgents.find((a) => a.branchId === branch.id) || state.bridgeAgents[0];

  const device: MultiBranchBiometricDevice = {
    id: `${params.companyId}::dev-${Date.now()}`,
    companyId: params.companyId,
    branchId: branch.id,
    branchName: branch.name,
    deviceCode: params.deviceCode.trim().toUpperCase(),
    name: params.name.trim(),
    manufacturer: params.manufacturer.trim(),
    model: params.model.trim(),
    serialNumber: params.serialNumber.trim(),
    protocol: params.protocol,
    host: params.host.trim(),
    port: params.port,
    bridgeAgentId: agent?.id || `${params.companyId}::agent-default`,
    bridgeHost: agent?.agentName || `${branch.code}-BRIDGE`,
    connectionStatus: 'ONLINE',
    lastHeartbeatAt: new Date().toISOString(),
    lastSyncAt: null,
    firmwareVersion: params.protocol,
    enrolledUserCount: 0,
    isActive: true,
    notes: params.notes?.trim() || null,
    sourceOrigin: 'PREVIEW_SANDBOX',
  };

  state.devices.push(device);
  state.syncLogs.unshift({
    id: `${params.companyId}::log-${Date.now()}`,
    companyId: params.companyId,
    branchId: branch.id,
    branchName: branch.name,
    deviceId: device.id,
    deviceName: device.name,
    eventType: 'CONNECTION_PROBE',
    severity: 'INFO',
    punchTimeIso: new Date().toISOString(),
    syncedAtIso: new Date().toISOString(),
    message: `Registered ${device.manufacturer} ${device.model} (${device.protocol}) on ${branch.name}.`,
    idempotencyKey: `DEV-REG:${device.serialNumber}`,
    recordsSynced: 0,
    duplicatesSkipped: 0,
  });

  notifySandboxListeners();
  return device;
}

export function togglePreviewBridgeOffline(params: {
  companyId: string;
  timezone?: string | null;
  agentId: string;
}): void {
  const state = getOrCreateSandbox(params.companyId, params.timezone);
  const agent = state.bridgeAgents.find((a) => a.id === params.agentId);
  if (!agent) return;

  if (agent.status === 'ONLINE') {
    agent.status = 'OFFLINE';
    agent.lastError = 'Simulated WAN outage — punches buffered safely in local SQLite/JSON queue.';
    for (const dev of state.devices) {
      if (dev.branchId === agent.branchId) {
        dev.connectionStatus = 'OFFLINE';
      }
    }
    notifySandboxListeners();
    return;
  }

  // Reconnect and auto-flush buffered punches preserving original punch timestamps
  const nowIso = new Date().toISOString();
  let flushedCount = 0;
  for (const punch of state.punchHistory) {
    if (punch.branchId === agent.branchId && punch.queuedOffline) {
      punch.queuedOffline = false;
      punch.syncStatus = 'PROCESSED';
      flushedCount += 1;
    }
  }
  agent.status = 'ONLINE';
  agent.offlineQueueCount = 0;
  agent.lastError = null;
  agent.lastRetryAt = nowIso;
  agent.lastSyncAt = nowIso;

  for (const dev of state.devices) {
    if (dev.branchId === agent.branchId) {
      dev.connectionStatus = 'ONLINE';
      dev.lastHeartbeatAt = nowIso;
      if (flushedCount > 0) dev.lastSyncAt = nowIso;
    }
  }

  if (flushedCount > 0) {
    const firstDev = state.devices.find((d) => d.branchId === agent.branchId);
    state.syncLogs.unshift({
      id: `${params.companyId}::log-${Date.now()}`,
      companyId: params.companyId,
      branchId: agent.branchId,
      branchName: agent.branchName,
      deviceId: firstDev?.id || 'bridge',
      deviceName: agent.agentName,
      eventType: 'OFFLINE_QUEUE_FLUSH',
      severity: 'INFO',
      punchTimeIso: nowIso,
      syncedAtIso: nowIso,
      message: `Flushed ${flushedCount} offline buffered punch(es) over HTTPS preserving original biometric punch timestamps.`,
      idempotencyKey: `FLUSH:${agent.branchId}:${nowIso}`,
      recordsSynced: flushedCount,
      duplicatesSkipped: 0,
    });
  }

  notifySandboxListeners();
}

export function testDuplicatePunchIdempotencyInPreview(params: {
  companyId: string;
  timezone?: string | null;
}): void {
  const state = getOrCreateSandbox(params.companyId, params.timezone);
  const existingPunch = state.punchHistory.find((p) => p.inOutMode === 'CHECK_IN' && !p.queuedOffline);
  if (!existingPunch) return;

  state.duplicatesSuppressedByBranch[existingPunch.branchId] =
    (state.duplicatesSuppressedByBranch[existingPunch.branchId] ?? 0) + 1;
  const agent = state.bridgeAgents.find((a) => a.branchId === existingPunch.branchId);
  if (agent) {
    agent.duplicatesBlockedToday += 1;
  }
  state.syncLogs.unshift({
    id: `${params.companyId}::log-dup-${Date.now()}`,
    companyId: params.companyId,
    branchId: existingPunch.branchId,
    branchName: existingPunch.branchName,
    deviceId: existingPunch.deviceId,
    deviceName: existingPunch.deviceName,
    eventType: 'DUPLICATE_BLOCKED',
    severity: 'WARN',
    punchTimeIso: existingPunch.punchTime,
    syncedAtIso: new Date().toISOString(),
    message: `Idempotent deduplication blocked re-transmitted punch for ${existingPunch.employeeName || existingPunch.userEnrollmentId}.`,
    idempotencyKey: existingPunch.idempotencyKey,
    recordsSynced: 0,
    duplicatesSkipped: 1,
  });
  notifySandboxListeners();
}
