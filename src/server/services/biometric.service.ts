import crypto from 'crypto';
import net from 'net';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  BatchPunchReconciliationSummary,
  BiometricBridgeProcessStatus,
  BiometricDeviceConnectionStatus,
  BiometricHealthDiagnosticsResponse,
  BiometricHealthState,
  BiometricTerminalHealthItem,
  BiometricTerminalItem,
  BiometricConnectionTestStatus,
  BiometricUserSyncJob,
  BiometricUserSyncJobStatus,
  ClaimUserSyncJobRequest,
  ClaimUserSyncJobResponse,
  CreateBiometricTerminalRequest,
  CreateBiometricTerminalResponse,
  BatchPunchSubmissionRequest,
  BatchPunchSubmissionResponse,
  DeviceEnrolledUserItem,
  PendingUserSyncJobSummary,
  ReportUserSyncJobFailureRequest,
  ReportUserSyncJobFailureResponse,
  SyncDeviceUsersRequest,
  SyncDeviceUsersResponse,
  TerminalHeartbeatRequest,
  TerminalHeartbeatResponse,
  TerminalUserSyncStatusResponse,
  TestBiometricConnectionResponse,
  TriggerTerminalSyncResponse,
  TriggerTerminalUserSyncResponse,
  BiometricTerminalStatus,
  BiometricProtocolType,
  BiometricVerifyType,
  PunchInOutMode,
  PunchReconciliationOptions,
  RawPunchEventInput,
  UpdateBiometricTerminalRequest,
} from '../../shared/types.js';
import { isValidLanHost, redactSensitiveText } from '../../shared/biometric.js';
import { AuditService } from './audit.service.js';
import { BiometricMappingService } from './biometric-mapping.service.js';
import { PunchReconciliationService } from './punch-reconciliation.service.js';
import { defaultAutoCheckoutScheduler } from './auto-checkout.scheduler.js';
import {
  computeCurrentDayUpperBoundUtc,
  computeCurrentLocalDayStartUtc,
  createBiometricSafetyError,
  evaluateReconciliationWindow,
  resolveStrictCompanyTimezone,
  validateReconciliationRequestPreDb,
} from './biometric-safety.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import { BranchScopeError, BranchScopePolicy } from '../security/branch-scope.policy.js';

const VALID_PROTOCOLS: ReadonlySet<BiometricProtocolType> = new Set([
  'ZKTECO_TCP_4370',
  'ZKTECO_ADMS_HTTP',
  'ANVIZ_CROSSCHEX',
  'HIKVISION_ISAPI',
  'SUPREMA_BIOSTAR',
  'CUSTOM_BRIDGE_HTTPS',
]);
const VALID_VERIFY_TYPES: BiometricVerifyType[] = ['FINGERPRINT', 'CARD', 'PASSWORD', 'FACE'];
const VALID_IN_OUT_MODES: PunchInOutMode[] = ['CHECK_IN', 'CHECK_OUT', 'BREAK_OUT', 'BREAK_IN'];
const MAX_BATCH_PUNCHES = 500;
const BRIDGE_TELEMETRY_SETTING_KEY = 'BIOMETRIC_BRIDGE_TELEMETRY_V1';
const HEARTBEAT_FRESHNESS_WINDOW_MS = 5 * 60 * 1000;
const USER_SYNC_QUEUE_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes to be claimed/completed before timeout
const USER_SYNC_EXECUTION_LEASE_MS = 60 * 1000; // 60 seconds active execution lease once claimed
const USER_SYNC_DEFAULT_MAX_ATTEMPTS = 3;

export interface TerminalBridgeTelemetry {
  deviceCode?: string | null;
  bridgeConnected?: boolean;
  bridgeHost?: string | null;
  bridgeVersion?: string | null;
  bridgePid?: number | null;
  deviceReachable?: boolean;
  lastDeviceContactAt?: string | null;
  lastBridgeHeartbeatAt?: string | null;
  lastSyncAttemptAt?: string | null;
  lastConnectionError?: string | null;
  lastProcessedPunchCount?: number;
  lastTestConnectionAt?: string | null;
  lastTestConnectionStatus?: BiometricConnectionTestStatus | null;
  lastTestConnectionMessage?: string | null;
  syncRequestedAt?: string | null;
  platform?: string | null;
  fingerprintAlgorithm?: string | null;
  lastUserSyncAt?: string | null;
  lastUserSyncAttemptAt?: string | null;
  lastUserSyncError?: string | null;
  discoveredUserCount?: number | null;
  syncedUserCount?: number | null;
  userSyncRequestedAt?: string | null;
  userSyncJob?: BiometricUserSyncJob | null;
  // Bridge sync-mode & punch observability telemetry
  syncMode?: 'USER_SYNC_ONLY' | 'FULL' | null;
  punchSyncBlocked?: boolean | null;
  punchSyncBlockReason?: string | null;
  effectiveCutoffIso?: string | null;
  pendingQueueSize?: number | null;
  lastFilteredHistoricalCount?: number | null;
  lastSkippedBeforeWatermarkCount?: number | null;
  lastSkippedDuplicateCount?: number | null;
  lastPulledRecordCount?: number | null;
  lastUploadedPunchCount?: number | null;
  lastDuplicatePunchCount?: number | null;
  lastSyncedPunchTimeIso?: string | null;
  latestPulledPunchTimeIso?: string | null;
  lastAutoReconcileAt?: string | null;
  lastAutoReconcileError?: string | null;
}

const telemetryCompanyLocks = new Map<string, Promise<void>>();
const inFlightCurrentDayRetries = new Set<string>();

export class BiometricService {
  /**
   * Serializes read-modify-write mutations to CompanySetting telemetry JSON per company
   * so concurrent heartbeats, UI sync requests, and job claims never clobber each other.
   */
  private static async withTelemetryLock<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
    const prev = telemetryCompanyLocks.get(companyId) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev.then(() => gate, () => gate);
    telemetryCompanyLocks.set(companyId, nextChain);

    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (telemetryCompanyLocks.get(companyId) === nextChain) {
        telemetryCompanyLocks.delete(companyId);
      }
    }
  }
  /**
   * Non-destructively reads per-terminal bridge telemetry stored in CompanySetting
   */
  private static async readBridgeTelemetryMap(companyId: string): Promise<Record<string, TerminalBridgeTelemetry>> {
    try {
      if (typeof prisma.companySetting?.findUnique !== 'function') {
        return {};
      }
      const row = await prisma.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: BRIDGE_TELEMETRY_SETTING_KEY,
          },
        },
      });
      if (!row?.value) return {};
      const parsed = JSON.parse(row.value);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, TerminalBridgeTelemetry>) : {};
    } catch {
      return {};
    }
  }

  /**
   * Non-destructively updates bridge telemetry for a single terminal inside CompanySetting
   */
  private static async upsertTerminalTelemetry(
    companyId: string,
    terminalId: string,
    patch: Partial<TerminalBridgeTelemetry>
  ): Promise<TerminalBridgeTelemetry> {
    return this.withTelemetryLock(companyId, async () => {
      const existingMap = await this.readBridgeTelemetryMap(companyId);
      const prev = existingMap[terminalId] || {};
      const nextEntry: TerminalBridgeTelemetry = {
        ...prev,
        ...patch,
      };

      if (typeof nextEntry.lastConnectionError === 'string') {
        nextEntry.lastConnectionError = redactSensitiveText(nextEntry.lastConnectionError).slice(0, 500);
      }
      if (typeof nextEntry.lastTestConnectionMessage === 'string') {
        nextEntry.lastTestConnectionMessage = redactSensitiveText(nextEntry.lastTestConnectionMessage).slice(0, 500);
      }
      if (typeof nextEntry.lastUserSyncError === 'string') {
        nextEntry.lastUserSyncError = redactSensitiveText(nextEntry.lastUserSyncError).slice(0, 500);
      }
      if (nextEntry.userSyncJob && typeof nextEntry.userSyncJob.error === 'string') {
        nextEntry.userSyncJob = {
          ...nextEntry.userSyncJob,
          error: redactSensitiveText(nextEntry.userSyncJob.error).slice(0, 500),
        };
      }

      existingMap[terminalId] = nextEntry;

      try {
        if (typeof prisma.companySetting?.upsert === 'function') {
          await prisma.companySetting.upsert({
            where: {
              companyId_key: {
                companyId,
                key: BRIDGE_TELEMETRY_SETTING_KEY,
              },
            },
            update: {
              value: JSON.stringify(existingMap),
            },
            create: {
              companyId,
              key: BRIDGE_TELEMETRY_SETTING_KEY,
              value: JSON.stringify(existingMap),
            },
          });
        }
      } catch {
        // Non-fatal: mocked tests or transient telemetry write failure must not abort punch ingestion
      }

      return nextEntry;
    });
  }

  /**
   * Atomically mutates telemetry for a single terminal using a transform callback.
   */
  private static async mutateTerminalTelemetry<T>(
    companyId: string,
    terminalId: string,
    mutator: (prev: TerminalBridgeTelemetry) => { next: TerminalBridgeTelemetry; result: T; persist?: boolean }
  ): Promise<{ telemetry: TerminalBridgeTelemetry; result: T }> {
    return this.withTelemetryLock(companyId, async () => {
      const existingMap = await this.readBridgeTelemetryMap(companyId);
      const prev = existingMap[terminalId] || {};
      const { next, result, persist = true } = mutator(prev);

      if (typeof next.lastConnectionError === 'string') {
        next.lastConnectionError = redactSensitiveText(next.lastConnectionError).slice(0, 500);
      }
      if (typeof next.lastUserSyncError === 'string') {
        next.lastUserSyncError = redactSensitiveText(next.lastUserSyncError).slice(0, 500);
      }
      if (next.userSyncJob && typeof next.userSyncJob.error === 'string') {
        next.userSyncJob = {
          ...next.userSyncJob,
          error: redactSensitiveText(next.userSyncJob.error).slice(0, 500),
        };
      }

      if (persist) {
        existingMap[terminalId] = next;
        try {
          if (typeof prisma.companySetting?.upsert === 'function') {
            await prisma.companySetting.upsert({
              where: {
                companyId_key: {
                  companyId,
                  key: BRIDGE_TELEMETRY_SETTING_KEY,
                },
              },
              update: {
                value: JSON.stringify(existingMap),
              },
              create: {
                companyId,
                key: BRIDGE_TELEMETRY_SETTING_KEY,
                value: JSON.stringify(existingMap),
              },
            });
          }
        } catch {
          // Non-fatal in mocked unit tests
        }
      }

      return { telemetry: next, result };
    });
  }

  /**
   * Evaluates a persisted user-sync job against its deadline without losing history.
   * Expired QUEUED/RUNNING jobs transition to FAILED with a clear diagnostic message
   * when no bridge claimed/completed them in time.
   */
  static evaluateUserSyncJob(
    job: BiometricUserSyncJob | null | undefined,
    nowMs: number = Date.now()
  ): BiometricUserSyncJob | null {
    if (!job) return null;
    if (job.status === 'QUEUED' || job.status === 'RUNNING') {
      const timeoutMs = new Date(job.timeoutAt).getTime();
      if (!Number.isNaN(timeoutMs) && nowMs > timeoutMs) {
        if (job.status === 'RUNNING' && job.attempts < job.maxAttempts) {
          return {
            ...job,
            status: 'FAILED',
            completedAt: new Date(nowMs).toISOString(),
            error:
              job.error ||
              'User sync job timed out while waiting for the Windows LAN Bridge to finish reading the device.',
          };
        }
        return {
          ...job,
          status: 'FAILED',
          completedAt: new Date(nowMs).toISOString(),
          error:
            job.error ||
            (job.status === 'QUEUED'
              ? 'User sync job timed out before the Windows LAN Bridge claimed it. Verify the bridge daemon is running and sending heartbeats.'
              : 'User sync job timed out while reading enrolled users from the biometric device.'),
        };
      }
    }
    return job;
  }

  /**
   * Determines whether a terminal has a claimable user-sync job.
   */
  private static getClaimableJobSummary(
    telemetry: TerminalBridgeTelemetry,
    nowMs: number = Date.now()
  ): PendingUserSyncJobSummary | null {
    const job = telemetry.userSyncJob;
    if (!job) return null;
    const timeoutMs = new Date(job.timeoutAt).getTime();

    if (job.status === 'QUEUED') {
      if (!Number.isNaN(timeoutMs) && nowMs > timeoutMs) {
        return null;
      }
      return {
        jobId: job.jobId,
        requestedAt: job.requestedAt,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        timeoutAt: job.timeoutAt,
      };
    }

    // Re-claimable if an earlier bridge execution lease expired and retry budget remains
    if (job.status === 'RUNNING' && !Number.isNaN(timeoutMs) && nowMs > timeoutMs && job.attempts < job.maxAttempts) {
      return {
        jobId: job.jobId,
        requestedAt: job.requestedAt,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        timeoutAt: job.timeoutAt,
      };
    }

    return null;
  }

  /**
   * Lists registered biometric terminals scoped strictly to actor company
   */
  static async listTerminals(
    companyId: string,
    options?: {
      status?: BiometricTerminalStatus;
      includeInactive?: boolean;
      branchIds?: readonly string[];
    }
  ): Promise<BiometricTerminalItem[]> {
    if (options?.branchIds && options.branchIds.length === 0) {
      return [];
    }

    const where: {
      companyId: string;
      status?: BiometricTerminalStatus;
      isActive?: boolean;
      branchId?: string | { in: string[] };
    } = { companyId };

    if (options?.status) {
      where.status = options.status;
    }

    if (!options?.includeInactive) {
      where.isActive = true;
    }

    if (options?.branchIds && options.branchIds.length > 0) {
      where.branchId =
        options.branchIds.length === 1
          ? options.branchIds[0]
          : { in: [...options.branchIds] };
    }

    const [terminals, telemetryMap] = await Promise.all([
      prisma.biometricTerminal.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }],
        include: {
          registeredByUser: {
            select: { fullName: true },
          },
          branch: {
            select: { id: true, code: true, name: true },
          },
        },
      }),
      this.readBridgeTelemetryMap(companyId),
    ]);

    return terminals.map((t) => this.mapToTerminalItem(t, telemetryMap[t.id]));
  }

  /**
   * Derives effective terminal ONLINE/OFFLINE/ERROR/DEACTIVATED status using heartbeat freshness.
   * Documented fixed freshness window of 5 minutes (300,000 ms).
   */
  static getEffectiveStatus(terminal: {
    status: string;
    isActive: boolean;
    lastHeartbeatAt: Date | null;
  }): BiometricTerminalStatus {
    const now = Date.now();

    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      return 'DEACTIVATED';
    }
    if (terminal.status === 'ERROR') {
      return 'ERROR';
    }
    if (!terminal.lastHeartbeatAt || now - terminal.lastHeartbeatAt.getTime() > HEARTBEAT_FRESHNESS_WINDOW_MS) {
      return 'OFFLINE';
    }
    return 'ONLINE';
  }

  /**
   * Derives whether the Windows LAN Bridge daemon itself has sent a fresh heartbeat.
   */
  private static isBridgeFresh(
    terminal: { isActive: boolean; status: string; lastHeartbeatAt: Date | null },
    telemetry?: TerminalBridgeTelemetry
  ): boolean {
    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      return false;
    }
    const bridgeBeatIso =
      telemetry?.lastBridgeHeartbeatAt ||
      (terminal.lastHeartbeatAt ? new Date(terminal.lastHeartbeatAt).toISOString() : null);
    if (!bridgeBeatIso) return false;
    const bridgeBeatMs = new Date(bridgeBeatIso).getTime();
    if (Number.isNaN(bridgeBeatMs)) return false;
    const isFresh = Date.now() - bridgeBeatMs <= HEARTBEAT_FRESHNESS_WINDOW_MS;
    if (!isFresh) return false;
    return telemetry?.bridgeConnected !== false;
  }

  /**
   * Derives explicit Bridge Process status (ONLINE / OFFLINE) based strictly on fresh authenticated heartbeat.
   */
  static deriveBridgeStatus(
    terminal: { isActive: boolean; status: string; lastHeartbeatAt: Date | null },
    telemetry?: TerminalBridgeTelemetry
  ): BiometricBridgeProcessStatus {
    return this.isBridgeFresh(terminal, telemetry) ? 'ONLINE' : 'OFFLINE';
  }

  /**
   * Derives explicit Physical Device connection status (CONNECTED / DISCONNECTED / DEACTIVATED).
   * Never reports CONNECTED solely because the terminal is registered or because the bridge process is alive.
   */
  static deriveDeviceConnectionStatus(
    terminal: { isActive: boolean; status: string; lastHeartbeatAt: Date | null },
    telemetry?: TerminalBridgeTelemetry
  ): BiometricDeviceConnectionStatus {
    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      return 'DEACTIVATED';
    }
    const bridgeOnline = this.isBridgeFresh(terminal, telemetry);
    if (!bridgeOnline) {
      return 'DISCONNECTED';
    }
    if (telemetry?.deviceReachable === false) {
      return 'DISCONNECTED';
    }
    if (telemetry?.lastConnectionError) {
      return 'DISCONNECTED';
    }
    if (telemetry?.deviceReachable === true) {
      if (telemetry.lastDeviceContactAt) {
        const contactMs = new Date(telemetry.lastDeviceContactAt).getTime();
        if (!Number.isNaN(contactMs) && Date.now() - contactMs > HEARTBEAT_FRESHNESS_WINDOW_MS) {
          return 'DISCONNECTED';
        }
      }
      return 'CONNECTED';
    }
    // Legacy heartbeats without explicit deviceReachable field fall back to effective terminal status
    return this.getEffectiveStatus(terminal) === 'ONLINE' ? 'CONNECTED' : 'DISCONNECTED';
  }

  /**
   * Maps a Prisma biometric terminal record + bridge telemetry to a client-safe BiometricTerminalItem
   */
  static mapToTerminalItem(t: any, telemetry?: TerminalBridgeTelemetry): BiometricTerminalItem {
    const bridgeConnected = this.isBridgeFresh(t, telemetry);
    const bridgeStatus: BiometricBridgeProcessStatus = bridgeConnected ? 'ONLINE' : 'OFFLINE';
    const deviceConnectionStatus = this.deriveDeviceConnectionStatus(t, telemetry);
    const evaluatedJob = this.evaluateUserSyncJob(telemetry?.userSyncJob);
    const userSyncStatus: BiometricUserSyncJobStatus = evaluatedJob ? evaluatedJob.status : 'IDLE';

    return {
      id: t.id,
      companyId: t.companyId,
      branchId: t.branchId ?? t.branch?.id ?? null,
      branchCode: t.branch?.code ?? null,
      branchName: t.branch?.name ?? null,
      deviceCode: telemetry?.deviceCode ?? null,
      deviceSerialNumber: t.deviceSerialNumber,
      name: t.name,
      manufacturer: t.manufacturer ?? null,
      terminalModel: t.terminalModel,
      protocol: t.protocol ?? null,
      ipAddress: t.ipAddress,
      port: t.port,
      location: t.location,
      apiKeyPrefix: t.apiKeyPrefix,
      status: this.getEffectiveStatus(t),
      lastHeartbeatAt: t.lastHeartbeatAt
        ? (t.lastHeartbeatAt instanceof Date ? t.lastHeartbeatAt.toISOString() : new Date(t.lastHeartbeatAt).toISOString())
        : null,
      lastSyncAt: t.lastSyncAt
        ? (t.lastSyncAt instanceof Date ? t.lastSyncAt.toISOString() : new Date(t.lastSyncAt).toISOString())
        : null,
      firmwareVersion: t.firmwareVersion,
      registeredByUserId: t.registeredByUserId,
      registeredByUserName: t.registeredByUser?.fullName || null,
      isActive: t.isActive,
      notes: t.notes,
      createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : new Date(t.createdAt).toISOString(),
      updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : new Date(t.updatedAt).toISOString(),
      bridgeStatus,
      deviceConnectionStatus,
      deviceReachable: deviceConnectionStatus === 'CONNECTED',
      lastDeviceContactAt: telemetry?.lastDeviceContactAt ?? null,
      userSyncStatus,
      userSyncJob: evaluatedJob,
      bridgeConnected,
      bridgeHost: telemetry?.bridgeHost ?? null,
      bridgeVersion: telemetry?.bridgeVersion ?? null,
      lastBridgeHeartbeatAt: telemetry?.lastBridgeHeartbeatAt ?? null,
      lastSyncAttemptAt: telemetry?.lastSyncAttemptAt ?? null,
      lastConnectionError: telemetry?.lastConnectionError ?? null,
      lastProcessedPunchCount: telemetry?.lastProcessedPunchCount ?? 0,
      lastTestConnectionAt: telemetry?.lastTestConnectionAt ?? null,
      lastTestConnectionStatus: telemetry?.lastTestConnectionStatus ?? null,
      lastTestConnectionMessage: telemetry?.lastTestConnectionMessage ?? null,
      syncRequestedAt: telemetry?.syncRequestedAt ?? null,
      platform: telemetry?.platform ?? null,
      fingerprintAlgorithm: telemetry?.fingerprintAlgorithm ?? null,
      lastUserSyncAt: telemetry?.lastUserSyncAt ?? null,
      lastUserSyncAttemptAt: telemetry?.lastUserSyncAttemptAt ?? null,
      lastUserSyncError: evaluatedJob?.status === 'FAILED' && evaluatedJob.error
        ? evaluatedJob.error
        : telemetry?.lastUserSyncError ?? null,
      discoveredUserCount: telemetry?.discoveredUserCount ?? null,
      syncedUserCount: telemetry?.syncedUserCount ?? null,
      userSyncRequestedAt: telemetry?.userSyncRequestedAt ?? null,
      syncMode: telemetry?.syncMode ?? null,
      punchSyncBlocked: telemetry?.punchSyncBlocked ?? null,
      punchSyncBlockReason: telemetry?.punchSyncBlockReason ?? null,
      effectiveCutoffIso: telemetry?.effectiveCutoffIso ?? null,
      pendingQueueSize: telemetry?.pendingQueueSize ?? null,
      lastFilteredHistoricalCount: telemetry?.lastFilteredHistoricalCount ?? null,
      lastSkippedBeforeWatermarkCount: telemetry?.lastSkippedBeforeWatermarkCount ?? null,
      lastSkippedDuplicateCount: telemetry?.lastSkippedDuplicateCount ?? null,
      lastPulledRecordCount: telemetry?.lastPulledRecordCount ?? null,
      lastUploadedPunchCount: telemetry?.lastUploadedPunchCount ?? null,
      lastDuplicatePunchCount: telemetry?.lastDuplicatePunchCount ?? null,
      lastSyncedPunchTimeIso: telemetry?.lastSyncedPunchTimeIso ?? null,
      latestPulledPunchTimeIso: telemetry?.latestPulledPunchTimeIso ?? null,
      lastAutoReconcileAt: telemetry?.lastAutoReconcileAt ?? null,
      lastAutoReconcileError: telemetry?.lastAutoReconcileError ?? null,
    };
  }

  /**
   * Registers a new physical biometric terminal and generates a high-entropy API key.
   * Note: The plaintext API key is returned exactly once in the creation response.
   */
  static async registerTerminal(
    actor: AuthUser,
    input: CreateBiometricTerminalRequest,
    correlationId?: string
  ): Promise<CreateBiometricTerminalResponse> {
    const scopedBranchId = BranchScopePolicy.resolveWriteBranchId(actor, input.branchId, {
      allowNullForCompanyWide: true,
    });
    const deviceSerialNumber = (input.deviceSerialNumber || '').trim();
    if (!deviceSerialNumber) {
      const err = new Error('Device serial number is mandatory.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const name = (input.name || '').trim();
    if (!name) {
      const err = new Error('Terminal name is mandatory.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const rawIp = input.ipAddress?.trim() || null;
    if (rawIp && !isValidLanHost(rawIp)) {
      const err = new Error('Invalid LAN IP address or hostname format.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const resolvedPort = input.port === undefined ? 4370 : Number(input.port);
    if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
      const err = new Error('Hardware TCP port must be an integer between 1 and 65535.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Check duplicate serial number within tenant
    const duplicate = await prisma.biometricTerminal.findUnique({
      where: {
        companyId_deviceSerialNumber: {
          companyId: actor.companyId,
          deviceSerialNumber,
        },
      },
    });

    if (duplicate) {
      const err = new Error(
        `Biometric terminal with serial number '${deviceSerialNumber}' is already registered in this company.`
      );
      (err as { statusCode?: number }).statusCode = 409;
      throw err;
    }

    let validatedBranchId: string | null = null;
    if (scopedBranchId) {
      const branch = await prisma.branch.findUnique({ where: { id: scopedBranchId } });
      if (!branch || branch.companyId !== actor.companyId) {
        const err = new Error(
          'Referenced branch is invalid or belongs to another company.'
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 400;
        err.code = 'INVALID_BRANCH_ID';
        throw err;
      }
      validatedBranchId = branch.id;
    }

    let validatedProtocol: BiometricProtocolType | null = null;
    if (input.protocol) {
      if (!VALID_PROTOCOLS.has(input.protocol)) {
        const err = new Error(`Unsupported biometric protocol '${input.protocol}'.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      validatedProtocol = input.protocol;
    }

    const validatedManufacturer = input.manufacturer?.trim() || null;

    let validatedDeviceCode: string | null = null;
    if (input.deviceCode !== undefined && input.deviceCode !== null) {
      const trimmedDeviceCode = input.deviceCode.trim();
      if (trimmedDeviceCode.length > 32) {
        const err = new Error('Device code cannot exceed 32 characters.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      validatedDeviceCode = trimmedDeviceCode ? trimmedDeviceCode.toUpperCase() : null;
    }

    // Generate 256-bit cryptographically secure random API key
    const rawSecret = crypto.randomBytes(32).toString('hex');
    const plainApiKey = `bio_live_${rawSecret}`;
    const apiKeyHash = crypto.createHash('sha256').update(plainApiKey).digest('hex');
    const apiKeyPrefix = plainApiKey.slice(0, 12);

    const terminal = await prisma.biometricTerminal.create({
      data: {
        companyId: actor.companyId,
        branchId: validatedBranchId,
        deviceSerialNumber,
        name,
        manufacturer: validatedManufacturer,
        terminalModel: (input.terminalModel || 'ZKTeco-F22').trim(),
        protocol: validatedProtocol,
        ipAddress: rawIp,
        port: resolvedPort,
        location: input.location?.trim() || null,
        apiKeyHash,
        apiKeyPrefix,
        status: 'OFFLINE',
        registeredByUserId: actor.userId || actor.id,
        isActive: true,
        notes: input.notes?.trim() || null,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
        branch: {
          select: { id: true, code: true, name: true },
        },
      },
    });

    let persistedTelemetry: TerminalBridgeTelemetry | undefined;
    if (validatedDeviceCode !== null) {
      persistedTelemetry = await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
        deviceCode: validatedDeviceCode,
      });
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BIOMETRIC_TERMINAL_REGISTER',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        deviceCode: validatedDeviceCode,
        deviceSerialNumber: terminal.deviceSerialNumber,
        name: terminal.name,
        branchId: terminal.branchId,
        manufacturer: terminal.manufacturer,
        terminalModel: terminal.terminalModel,
        protocol: terminal.protocol,
        ipAddress: terminal.ipAddress,
        apiKeyPrefix: terminal.apiKeyPrefix,
      },
    });

    return {
      terminal: this.mapToTerminalItem(terminal, persistedTelemetry),
      apiKey: plainApiKey,
    };
  }

  /**
   * Updates terminal branch assignment, vendor/protocol metadata, or display settings.
   * Strictly company-scoped and preserves existing ESSL X2008 compatibility.
   */
  static async updateTerminal(
    actor: AuthUser,
    terminalId: string,
    input: UpdateBiometricTerminalRequest,
    correlationId?: string
  ): Promise<BiometricTerminalItem> {
    const existing = await prisma.biometricTerminal.findUnique({ where: { id: terminalId } });
    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Biometric terminal not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, existing.branchId, {
      action: 'WRITE',
      resourceName: 'biometric terminal',
    });

    if (input.branchId !== undefined) {
      BranchScopePolicy.resolveWriteBranchId(actor, input.branchId, {
        allowNullForCompanyWide: true,
        allowUndefinedOnPatch: true,
      });
    }

    const updateData: {
      branchId?: string | null;
      name?: string;
      manufacturer?: string | null;
      terminalModel?: string;
      protocol?: BiometricProtocolType | null;
      ipAddress?: string | null;
      port?: number;
      location?: string | null;
      notes?: string | null;
    } = {};

    if (input.branchId !== undefined) {
      if (input.branchId === null) {
        updateData.branchId = null;
      } else if (typeof input.branchId !== 'string') {
        const err = new Error("Field 'branchId' must be a UUID string or null.") as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 400;
        err.code = 'INVALID_BRANCH_ID';
        throw err;
      } else {
        const trimmedBranchId = input.branchId.trim();
        if (trimmedBranchId) {
          if (!isCanonicalUuid(trimmedBranchId)) {
            const err = new Error("Invalid 'branchId': must be a valid canonical UUID.") as Error & {
              statusCode?: number;
              code?: string;
            };
            err.statusCode = 400;
            err.code = 'INVALID_BRANCH_ID';
            throw err;
          }
          const branch = await prisma.branch.findUnique({ where: { id: trimmedBranchId } });
          if (!branch || branch.companyId !== actor.companyId) {
            const err = new Error(
              'Referenced branch is invalid or belongs to another company.'
            ) as Error & { statusCode?: number; code?: string };
            err.statusCode = 400;
            err.code = 'INVALID_BRANCH_ID';
            throw err;
          }
          updateData.branchId = branch.id;
        } else {
          updateData.branchId = null;
        }
      }
    }

    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (!trimmed) {
        const err = new Error('Terminal name cannot be empty.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.name = trimmed;
    }

    if (input.manufacturer !== undefined) {
      updateData.manufacturer = input.manufacturer?.trim() || null;
    }

    if (input.terminalModel !== undefined) {
      const trimmed = input.terminalModel.trim();
      if (!trimmed) {
        const err = new Error('Terminal model cannot be empty.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.terminalModel = trimmed;
    }

    if (input.protocol !== undefined) {
      if (input.protocol && !VALID_PROTOCOLS.has(input.protocol)) {
        const err = new Error(`Unsupported biometric protocol '${input.protocol}'.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.protocol = input.protocol || null;
    }

    if (input.ipAddress !== undefined) {
      const rawIp = input.ipAddress?.trim() || null;
      if (rawIp && !isValidLanHost(rawIp)) {
        const err = new Error('Invalid LAN IP address or hostname format.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.ipAddress = rawIp;
    }

    if (input.port !== undefined) {
      const resolvedPort = Number(input.port);
      if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
        const err = new Error('Hardware TCP port must be an integer between 1 and 65535.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      updateData.port = resolvedPort;
    }

    if (input.location !== undefined) {
      updateData.location = input.location?.trim() || null;
    }
    if (input.notes !== undefined) {
      updateData.notes = input.notes?.trim() || null;
    }

    let nextDeviceCode: string | null | undefined;
    if (input.deviceCode !== undefined) {
      if (input.deviceCode === null) {
        nextDeviceCode = null;
      } else {
        const trimmedDeviceCode = input.deviceCode.trim();
        if (trimmedDeviceCode.length > 32) {
          const err = new Error('Device code cannot exceed 32 characters.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        nextDeviceCode = trimmedDeviceCode ? trimmedDeviceCode.toUpperCase() : null;
      }
    }

    const updated = await prisma.biometricTerminal.update({
      where: { id: terminalId },
      data: updateData,
      include: {
        registeredByUser: { select: { fullName: true } },
        branch: { select: { id: true, code: true, name: true } },
      },
    });

    let telemetryMap: Record<string, TerminalBridgeTelemetry>;
    if (nextDeviceCode !== undefined) {
      const updatedEntry = await this.upsertTerminalTelemetry(actor.companyId, updated.id, {
        deviceCode: nextDeviceCode,
      });
      telemetryMap = { [updated.id]: updatedEntry };
    } else {
      telemetryMap = await this.readBridgeTelemetryMap(actor.companyId);
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BIOMETRIC_TERMINAL_UPDATE',
      entity: 'BiometricTerminal',
      entityId: updated.id,
      correlationId,
      details: {
        ...updateData,
        ...(nextDeviceCode !== undefined ? { deviceCode: nextDeviceCode } : {}),
      },
    });

    return this.mapToTerminalItem(updated, telemetryMap[updated.id]);
  }

  /**
   * Processes a keepalive heartbeat from an authenticated physical terminal or LAN bridge daemon
   */
  static async recordHeartbeat(
    terminal: any,
    payload: TerminalHeartbeatRequest,
    correlationId?: string
  ): Promise<TerminalHeartbeatResponse> {
    if (
      payload.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() &&
      terminal.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() !== terminal.deviceSerialNumber
    ) {
      const mismatchMsg = `Serial number mismatch reported by bridge: expected '${terminal.deviceSerialNumber}', received '${payload.deviceSerialNumber.trim()}'.`;
      await this.upsertTerminalTelemetry(terminal.companyId, terminal.id, {
        bridgeConnected: false,
        lastBridgeHeartbeatAt: new Date().toISOString(),
        lastConnectionError: mismatchMsg,
      });
      const err = new Error(mismatchMsg);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const now = new Date();
    const hasConnectionError =
      typeof payload.lastConnectionError === 'string' && payload.lastConnectionError.trim().length > 0;
    const bridgeAlive = payload.bridgeConnected !== false;
    // Physical device is only considered online when bridge is alive, has no connection error,
    // and did NOT explicitly report deviceReachable === false.
    const isDeviceOnline = bridgeAlive && !hasConnectionError && payload.deviceReachable !== false;
    const derivedStatus: BiometricTerminalStatus = hasConnectionError
      ? 'ERROR'
      : isDeviceOnline
      ? 'ONLINE'
      : 'OFFLINE';

    const dataToUpdate: {
      lastHeartbeatAt: Date;
      status: BiometricTerminalStatus;
      firmwareVersion?: string;
      lastSyncAt?: Date;
    } = {
      lastHeartbeatAt: now,
      status: derivedStatus,
    };

    if (payload.firmwareVersion && payload.firmwareVersion.trim()) {
      dataToUpdate.firmwareVersion = payload.firmwareVersion.trim();
    }

    if (payload.lastSyncAt) {
      const parsedLastSync = new Date(payload.lastSyncAt);
      if (!Number.isNaN(parsedLastSync.getTime())) {
        dataToUpdate.lastSyncAt = parsedLastSync;
      }
    }

    await prisma.biometricTerminal.update({
      where: { id: terminal.id },
      data: dataToUpdate,
    });

    const telemetryPatch: Partial<TerminalBridgeTelemetry> = {
      bridgeConnected: bridgeAlive,
      lastBridgeHeartbeatAt: now.toISOString(),
      lastConnectionError: hasConnectionError ? redactSensitiveText(payload.lastConnectionError!.trim()) : null,
    };

    if (typeof payload.deviceReachable === 'boolean') {
      telemetryPatch.deviceReachable = payload.deviceReachable;
    } else if (hasConnectionError) {
      telemetryPatch.deviceReachable = false;
    }
    if (payload.lastDeviceContactAt !== undefined) {
      telemetryPatch.lastDeviceContactAt = payload.lastDeviceContactAt;
    }
    if (typeof payload.bridgePid === 'number' && Number.isInteger(payload.bridgePid) && payload.bridgePid > 0) {
      telemetryPatch.bridgePid = payload.bridgePid;
    }
    if (payload.bridgeHost) telemetryPatch.bridgeHost = payload.bridgeHost.trim().slice(0, 128);
    if (payload.bridgeVersion) telemetryPatch.bridgeVersion = payload.bridgeVersion.trim().slice(0, 64);
    if (payload.platform) telemetryPatch.platform = payload.platform.trim().slice(0, 64);
    if (payload.fingerprintAlgorithm) {
      telemetryPatch.fingerprintAlgorithm = payload.fingerprintAlgorithm.trim().slice(0, 64);
    }
    if (typeof payload.lastProcessedPunchCount === 'number' && payload.lastProcessedPunchCount >= 0) {
      telemetryPatch.lastProcessedPunchCount = payload.lastProcessedPunchCount;
    }
    if (payload.lastSyncAttemptAt) {
      telemetryPatch.lastSyncAttemptAt = payload.lastSyncAttemptAt;
    }
    if (payload.lastUserSyncAt !== undefined) {
      telemetryPatch.lastUserSyncAt = payload.lastUserSyncAt;
    }
    if (payload.lastUserSyncAttemptAt !== undefined) {
      telemetryPatch.lastUserSyncAttemptAt = payload.lastUserSyncAttemptAt;
    }
    if (payload.lastUserSyncError !== undefined) {
      telemetryPatch.lastUserSyncError = payload.lastUserSyncError
        ? redactSensitiveText(payload.lastUserSyncError.trim())
        : null;
    }
    if (typeof payload.discoveredUserCount === 'number' && payload.discoveredUserCount >= 0) {
      telemetryPatch.discoveredUserCount = payload.discoveredUserCount;
    }
    if (typeof payload.syncedUserCount === 'number' && payload.syncedUserCount >= 0) {
      telemetryPatch.syncedUserCount = payload.syncedUserCount;
    }
    if (payload.syncMode === 'FULL' || payload.syncMode === 'USER_SYNC_ONLY') {
      telemetryPatch.syncMode = payload.syncMode;
    }
    if (typeof payload.punchSyncBlocked === 'boolean') {
      telemetryPatch.punchSyncBlocked = payload.punchSyncBlocked;
    }
    if (payload.punchSyncBlockReason !== undefined) {
      telemetryPatch.punchSyncBlockReason = payload.punchSyncBlockReason
        ? redactSensitiveText(payload.punchSyncBlockReason.trim()).slice(0, 500)
        : null;
    }
    if (payload.effectiveCutoffIso !== undefined) {
      telemetryPatch.effectiveCutoffIso = payload.effectiveCutoffIso;
    }
    if (typeof payload.pendingQueueSize === 'number' && payload.pendingQueueSize >= 0) {
      telemetryPatch.pendingQueueSize = payload.pendingQueueSize;
    }
    if (typeof payload.lastFilteredHistoricalCount === 'number' && payload.lastFilteredHistoricalCount >= 0) {
      telemetryPatch.lastFilteredHistoricalCount = payload.lastFilteredHistoricalCount;
    }
    if (
      typeof payload.lastSkippedBeforeWatermarkCount === 'number' &&
      payload.lastSkippedBeforeWatermarkCount >= 0
    ) {
      telemetryPatch.lastSkippedBeforeWatermarkCount = payload.lastSkippedBeforeWatermarkCount;
    }
    if (typeof payload.lastSkippedDuplicateCount === 'number' && payload.lastSkippedDuplicateCount >= 0) {
      telemetryPatch.lastSkippedDuplicateCount = payload.lastSkippedDuplicateCount;
    }
    if (typeof payload.lastPulledRecordCount === 'number' && payload.lastPulledRecordCount >= 0) {
      telemetryPatch.lastPulledRecordCount = payload.lastPulledRecordCount;
    }
    if (typeof payload.lastUploadedPunchCount === 'number' && payload.lastUploadedPunchCount >= 0) {
      telemetryPatch.lastUploadedPunchCount = payload.lastUploadedPunchCount;
    }
    if (typeof payload.lastDuplicatePunchCount === 'number' && payload.lastDuplicatePunchCount >= 0) {
      telemetryPatch.lastDuplicatePunchCount = payload.lastDuplicatePunchCount;
    }
    if (payload.lastSyncedPunchTimeIso !== undefined) {
      telemetryPatch.lastSyncedPunchTimeIso = payload.lastSyncedPunchTimeIso;
    }
    if (payload.latestPulledPunchTimeIso !== undefined) {
      telemetryPatch.latestPulledPunchTimeIso = payload.latestPulledPunchTimeIso;
    }

    if (Array.isArray(payload.deviceUsers)) {
      const snap = await BiometricMappingService.saveDeviceUsersSnapshot(
        terminal.companyId,
        terminal.id,
        payload.deviceUsers
      );
      telemetryPatch.lastUserSyncAt = snap.syncedAt;
      telemetryPatch.lastUserSyncAttemptAt = snap.syncedAt;
      telemetryPatch.lastUserSyncError = null;
      telemetryPatch.discoveredUserCount = snap.discoveredCount;
      telemetryPatch.syncedUserCount = snap.syncedCount;
    }

    const updatedTelemetry = await this.upsertTerminalTelemetry(terminal.companyId, terminal.id, telemetryPatch);

    // Check if an admin requested an out-of-band bridge punch sync after the last sync attempt
    let syncRequested = false;
    if (updatedTelemetry.syncRequestedAt) {
      const reqMs = new Date(updatedTelemetry.syncRequestedAt).getTime();
      const attemptMs = updatedTelemetry.lastSyncAttemptAt
        ? new Date(updatedTelemetry.lastSyncAttemptAt).getTime()
        : 0;
      syncRequested = !Number.isNaN(reqMs) && reqMs > attemptMs;
    }

    const pendingUserSyncJob = this.getClaimableJobSummary(updatedTelemetry, now.getTime());
    let userSyncRequested = pendingUserSyncJob !== null;
    if (!userSyncRequested && !updatedTelemetry.userSyncJob && updatedTelemetry.userSyncRequestedAt) {
      const reqMs = new Date(updatedTelemetry.userSyncRequestedAt).getTime();
      const attemptMs = updatedTelemetry.lastUserSyncAttemptAt
        ? new Date(updatedTelemetry.lastUserSyncAttemptAt).getTime()
        : 0;
      userSyncRequested = !Number.isNaN(reqMs) && reqMs > attemptMs;
    }

    const bridgeStatus: BiometricBridgeProcessStatus = bridgeAlive ? 'ONLINE' : 'OFFLINE';
    const deviceConnectionStatus: BiometricDeviceConnectionStatus = isDeviceOnline
      ? 'CONNECTED'
      : 'DISCONNECTED';

    // Opportunistic non-blocking current-day reconciliation retry in live runtimes if any current-day
    // mapped/errored punches were left behind by a prior transient DB failure.
    // Strictly bounded to today's cutoff; directly testable via maybeRunCurrentDayReconciliationRetry().
    if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
      void this.maybeRunCurrentDayReconciliationRetry(terminal.companyId, terminal.id, correlationId);
    }

    return {
      success: true,
      serverTime: now.toISOString(),
      terminalId: terminal.id,
      terminalName: terminal.name,
      status: derivedStatus,
      bridgeStatus,
      deviceConnectionStatus,
      syncRequested,
      syncRequestedAt: syncRequested ? updatedTelemetry.syncRequestedAt || null : null,
      userSyncRequested,
      userSyncRequestedAt: userSyncRequested
        ? pendingUserSyncJob?.requestedAt || updatedTelemetry.userSyncRequestedAt || null
        : null,
      pendingUserSyncJob,
    };
  }

  /**
   * Non-blocking durable self-recovery check: retries any current-day PENDING (mapped) or ERROR
   * punches for a single terminal. Strictly bounded to today's company-local window and never
   * touches historical punches older than today's cutoff.
   */
  static async maybeRunCurrentDayReconciliationRetry(
    companyId: string,
    terminalId: string,
    correlationId?: string
  ): Promise<void> {
    const lockKey = `${companyId}:${terminalId}`;
    if (inFlightCurrentDayRetries.has(lockKey)) {
      return;
    }
    if (
      typeof prisma.company?.findUnique !== 'function' ||
      typeof prisma.rawPunchLog?.count !== 'function'
    ) {
      return;
    }

    inFlightCurrentDayRetries.add(lockKey);
    try {
      const companyTimezone = await resolveStrictCompanyTimezone(companyId, prisma);
      const now = new Date();
      const dayStart = computeCurrentLocalDayStartUtc(companyTimezone, now);
      const dayUpper = computeCurrentDayUpperBoundUtc(companyTimezone, now);

      const retryableCount = await prisma.rawPunchLog.count({
        where: {
          companyId,
          terminalId,
          punchTime: { gte: dayStart, lte: dayUpper },
          OR: [
            { syncStatus: 'ERROR' },
            { syncStatus: 'PENDING', matchedEmployeeId: { not: null } },
          ],
        },
      });

      if (!retryableCount || retryableCount <= 0) {
        return;
      }

      const retryResult = await PunchReconciliationService.retryCurrentDayPendingForTerminal(
        companyId,
        terminalId,
        correlationId,
        50
      );

      await this.upsertTerminalTelemetry(companyId, terminalId, {
        lastAutoReconcileAt: new Date().toISOString(),
        lastAutoReconcileError:
          retryResult.errors > 0
            ? redactSensitiveText(
                retryResult.results.find((r) => r.status === 'ERROR')?.message ||
                  `${retryResult.errors} current-day punch(es) failed reconciliation.`
              )
            : null,
      });
    } catch {
      // Non-fatal background retry: raw punches remain durably stored for next cycle
    } finally {
      inFlightCurrentDayRetries.delete(lockKey);
    }
  }

  /**
   * Atomically claims a pending or retryable user-sync job for an authenticated terminal (POST /api/biometric/users/jobs/claim).
   * Enforces serial verification, single-claim lease semantics, and strict tenant/terminal isolation.
   */
  static async claimPendingUserSyncJob(
    terminal: any,
    payload: ClaimUserSyncJobRequest = {},
    correlationId?: string
  ): Promise<ClaimUserSyncJobResponse> {
    if (
      payload.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() &&
      terminal.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() !== terminal.deviceSerialNumber
    ) {
      const mismatchMsg = `Serial number mismatch during user-sync job claim: expected '${terminal.deviceSerialNumber}', received '${payload.deviceSerialNumber.trim()}'.`;
      const err = new Error(mismatchMsg);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const { result } = await this.mutateTerminalTelemetry<{ claimed: boolean; job: BiometricUserSyncJob | null }>(
      terminal.companyId,
      terminal.id,
      (prev) => {
        const existingJob = prev.userSyncJob;
        if (!existingJob) {
          // Support legacy timestamp-only requests by materializing a tracked job
          if (prev.userSyncRequestedAt) {
            const reqMs = new Date(prev.userSyncRequestedAt).getTime();
            const attemptMs = prev.lastUserSyncAttemptAt ? new Date(prev.lastUserSyncAttemptAt).getTime() : 0;
            if (!Number.isNaN(reqMs) && reqMs > attemptMs) {
              const materialized: BiometricUserSyncJob = {
                jobId: crypto.randomUUID(),
                status: 'RUNNING',
                requestedAt: prev.userSyncRequestedAt,
                claimedAt: nowIso,
                startedAt: nowIso,
                completedAt: null,
                timeoutAt: new Date(nowMs + USER_SYNC_EXECUTION_LEASE_MS).toISOString(),
                attempts: 1,
                maxAttempts: USER_SYNC_DEFAULT_MAX_ATTEMPTS,
                error: null,
                bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost || null,
              };
              return {
                next: {
                  ...prev,
                  bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost,
                  bridgeVersion: payload.bridgeVersion?.trim().slice(0, 64) || prev.bridgeVersion,
                  lastUserSyncAttemptAt: nowIso,
                  userSyncJob: materialized,
                },
                result: { claimed: true, job: materialized },
              };
            }
          }
          return { next: prev, result: { claimed: false, job: null }, persist: false };
        }

        const timeoutMs = new Date(existingJob.timeoutAt).getTime();
        const isExpired = !Number.isNaN(timeoutMs) && nowMs > timeoutMs;

        if (existingJob.status === 'QUEUED') {
          if (isExpired) {
            const timedOutJob: BiometricUserSyncJob = {
              ...existingJob,
              status: 'FAILED',
              completedAt: nowIso,
              error: 'User sync job timed out before the Windows LAN Bridge claimed it.',
            };
            return {
              next: {
                ...prev,
                userSyncRequestedAt: null,
                lastUserSyncError: timedOutJob.error,
                userSyncJob: timedOutJob,
              },
              result: { claimed: false, job: null },
            };
          }

          const claimedJob: BiometricUserSyncJob = {
            ...existingJob,
            status: 'RUNNING',
            claimedAt: nowIso,
            startedAt: nowIso,
            completedAt: null,
            timeoutAt: new Date(nowMs + USER_SYNC_EXECUTION_LEASE_MS).toISOString(),
            attempts: existingJob.attempts + 1,
            error: null,
            bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost || null,
          };

          return {
            next: {
              ...prev,
              bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost,
              bridgeVersion: payload.bridgeVersion?.trim().slice(0, 64) || prev.bridgeVersion,
              lastUserSyncAttemptAt: nowIso,
              lastUserSyncError: null,
              userSyncJob: claimedJob,
            },
            result: { claimed: true, job: claimedJob },
          };
        }

        // Allow lease takeover only if a RUNNING job expired and still has retry attempts
        if (existingJob.status === 'RUNNING' && isExpired) {
          if (existingJob.attempts < existingJob.maxAttempts) {
            const retriedJob: BiometricUserSyncJob = {
              ...existingJob,
              status: 'RUNNING',
              claimedAt: nowIso,
              startedAt: nowIso,
              completedAt: null,
              timeoutAt: new Date(nowMs + USER_SYNC_EXECUTION_LEASE_MS).toISOString(),
              attempts: existingJob.attempts + 1,
              error: null,
              bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost || null,
            };
            return {
              next: {
                ...prev,
                lastUserSyncAttemptAt: nowIso,
                userSyncJob: retriedJob,
              },
              result: { claimed: true, job: retriedJob },
            };
          }

          const timedOutJob: BiometricUserSyncJob = {
            ...existingJob,
            status: 'FAILED',
            completedAt: nowIso,
            error: 'User sync job exceeded maximum retry attempts after execution timeout.',
          };
          return {
            next: {
              ...prev,
              userSyncRequestedAt: null,
              lastUserSyncError: timedOutJob.error,
              userSyncJob: timedOutJob,
            },
            result: { claimed: false, job: null },
          };
        }

        // Already RUNNING (not expired) or terminal (SUCCESS/FAILED)
        return { next: prev, result: { claimed: false, job: null }, persist: false };
      }
    );

    if (result.claimed && result.job) {
      await AuditService.log({
        companyId: terminal.companyId,
        userId: terminal.registeredByUserId,
        action: 'BIOMETRIC_DEVICE_USER_SYNC_STARTED',
        entity: 'BiometricTerminal',
        entityId: terminal.id,
        correlationId,
        details: {
          jobId: result.job.jobId,
          attempt: result.job.attempts,
          maxAttempts: result.job.maxAttempts,
          deviceSerialNumber: terminal.deviceSerialNumber,
          bridgeHost: result.job.bridgeHost,
        },
      });
    }

    return {
      success: true,
      claimed: result.claimed,
      terminalId: terminal.id,
      job: result.job,
    };
  }

  /**
   * Records a user-sync job failure reported by an authenticated bridge (POST /api/biometric/users/jobs/fail).
   * Supports bounded retry (returning to QUEUED when retryable and attempts < maxAttempts) or terminal FAILED state.
   */
  static async reportUserSyncJobFailure(
    terminal: any,
    payload: ReportUserSyncJobFailureRequest,
    correlationId?: string
  ): Promise<ReportUserSyncJobFailureResponse> {
    if (!payload || typeof payload.error !== 'string' || !payload.error.trim()) {
      const err = new Error('Failure report must include a non-empty "error" message.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      payload.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() &&
      terminal.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() !== terminal.deviceSerialNumber
    ) {
      const mismatchMsg = `Serial number mismatch during user-sync failure report: expected '${terminal.deviceSerialNumber}', received '${payload.deviceSerialNumber.trim()}'.`;
      const err = new Error(mismatchMsg);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const sanitizedError = redactSensitiveText(payload.error.trim()).slice(0, 500);
    const now = new Date();
    const nowIso = now.toISOString();

    const { result: updatedJob } = await this.mutateTerminalTelemetry<BiometricUserSyncJob | null>(
      terminal.companyId,
      terminal.id,
      (prev) => {
        const existingJob = prev.userSyncJob;
        if (payload.jobId && existingJob && existingJob.jobId !== payload.jobId) {
          // Ignore stale failure reports for an older superseded job
          return { next: prev, result: existingJob, persist: false };
        }

        const shouldRequeue =
          payload.retryable === true &&
          existingJob !== null &&
          existingJob !== undefined &&
          existingJob.attempts < existingJob.maxAttempts;

        const nextJob: BiometricUserSyncJob = existingJob
          ? {
              ...existingJob,
              status: shouldRequeue ? 'QUEUED' : 'FAILED',
              completedAt: shouldRequeue ? null : nowIso,
              timeoutAt: shouldRequeue
                ? new Date(now.getTime() + USER_SYNC_QUEUE_TIMEOUT_MS).toISOString()
                : existingJob.timeoutAt,
              error: sanitizedError,
              bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || existingJob.bridgeHost || null,
            }
          : {
              jobId: payload.jobId || crypto.randomUUID(),
              status: 'FAILED',
              requestedAt: prev.userSyncRequestedAt || nowIso,
              claimedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              timeoutAt: nowIso,
              attempts: 1,
              maxAttempts: USER_SYNC_DEFAULT_MAX_ATTEMPTS,
              error: sanitizedError,
              bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost || null,
            };

        return {
          next: {
            ...prev,
            bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost,
            bridgeVersion: payload.bridgeVersion?.trim().slice(0, 64) || prev.bridgeVersion,
            deviceReachable:
              typeof payload.deviceReachable === 'boolean' ? payload.deviceReachable : prev.deviceReachable,
            lastConnectionError:
              payload.deviceReachable === false ? sanitizedError : prev.lastConnectionError,
            lastUserSyncAttemptAt: nowIso,
            lastUserSyncError: sanitizedError,
            userSyncRequestedAt: shouldRequeue ? prev.userSyncRequestedAt || nowIso : null,
            userSyncJob: nextJob,
          },
          result: nextJob,
        };
      }
    );

    if (payload.deviceReachable === false && typeof prisma.biometricTerminal?.update === 'function') {
      await prisma.biometricTerminal.update({
        where: { id: terminal.id },
        data: { status: 'ERROR' },
      });
    }

    await AuditService.log({
      companyId: terminal.companyId,
      userId: terminal.registeredByUserId,
      action: 'BIOMETRIC_DEVICE_USER_SYNC_FAILED',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        jobId: updatedJob?.jobId || payload.jobId || null,
        status: updatedJob?.status || 'FAILED',
        attempts: updatedJob?.attempts || 1,
        maxAttempts: updatedJob?.maxAttempts || USER_SYNC_DEFAULT_MAX_ATTEMPTS,
        deviceSerialNumber: terminal.deviceSerialNumber,
        deviceReachable: payload.deviceReachable ?? null,
        error: sanitizedError,
      },
    });

    return {
      success: true,
      terminalId: terminal.id,
      job: updatedJob,
    };
  }

  /**
   * Dedicated authenticated hardware user synchronization ingestion endpoint (POST /api/biometric/users).
   * Persists verified hardware users idempotently, enforces serial & company ownership, and updates job + telemetry.
   * NEVER triggers punch ingestion or PunchReconciliationService.
   */
  static async syncDeviceUsers(
    terminal: any,
    payload: SyncDeviceUsersRequest,
    correlationId?: string
  ): Promise<SyncDeviceUsersResponse> {
    if (!payload || !Array.isArray(payload.deviceUsers)) {
      const err = new Error('Payload must contain a "deviceUsers" array of enrolled hardware users.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      payload.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() &&
      terminal.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() !== terminal.deviceSerialNumber
    ) {
      const mismatchMsg = `Device serial number mismatch during hardware user sync: expected '${terminal.deviceSerialNumber}', received '${payload.deviceSerialNumber.trim()}'.`;
      await this.upsertTerminalTelemetry(terminal.companyId, terminal.id, {
        lastUserSyncAttemptAt: new Date().toISOString(),
        lastUserSyncError: mismatchMsg,
      });
      const err = new Error(mismatchMsg);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const attemptIso = payload.discoveredAt || new Date().toISOString();
    const discoveredCount =
      typeof payload.discoveredCount === 'number' && payload.discoveredCount >= 0
        ? payload.discoveredCount
        : payload.deviceUsers.length;

    const snap = await BiometricMappingService.saveDeviceUsersSnapshot(
      terminal.companyId,
      terminal.id,
      payload.deviceUsers,
      { throwOnError: true }
    );

    const now = new Date();
    const nowIso = now.toISOString();
    // Only mark continuous bridge daemon heartbeat fresh if this upload came from a running daemon
    // (one-shot CLI --sync-users-once sends bridgeDaemonRunning: false so it does not mask an offline daemon).
    const isContinuousDaemon = payload.bridgeDaemonRunning !== false;

    if (isContinuousDaemon && typeof prisma.biometricTerminal?.update === 'function') {
      await prisma.biometricTerminal.update({
        where: { id: terminal.id },
        data: {
          lastHeartbeatAt: now,
          status: 'ONLINE',
        },
      });
    }

    const { result: completedJob } = await this.mutateTerminalTelemetry<BiometricUserSyncJob>(
      terminal.companyId,
      terminal.id,
      (prev) => {
        const existingJob = prev.userSyncJob;
        const jobMatches = !payload.jobId || !existingJob || existingJob.jobId === payload.jobId;
        const completed: BiometricUserSyncJob =
          existingJob && jobMatches
            ? {
                ...existingJob,
                status: 'SUCCESS',
                completedAt: snap.syncedAt,
                discoveredCount,
                syncedCount: snap.syncedCount,
                error: null,
                bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || existingJob.bridgeHost || null,
              }
            : {
                jobId: payload.jobId || crypto.randomUUID(),
                status: 'SUCCESS',
                requestedAt: prev.userSyncRequestedAt || attemptIso,
                claimedAt: attemptIso,
                startedAt: attemptIso,
                completedAt: snap.syncedAt,
                timeoutAt: snap.syncedAt,
                attempts: 1,
                maxAttempts: USER_SYNC_DEFAULT_MAX_ATTEMPTS,
                discoveredCount,
                syncedCount: snap.syncedCount,
                error: null,
                bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost || null,
              };

        return {
          next: {
            ...prev,
            bridgeConnected: isContinuousDaemon ? true : prev.bridgeConnected ?? false,
            bridgeHost: payload.bridgeHost?.trim().slice(0, 128) || prev.bridgeHost,
            bridgeVersion: payload.bridgeVersion?.trim().slice(0, 64) || prev.bridgeVersion,
            lastBridgeHeartbeatAt: isContinuousDaemon ? nowIso : prev.lastBridgeHeartbeatAt ?? null,
            deviceReachable: true,
            lastDeviceContactAt: nowIso,
            lastConnectionError: null,
            lastUserSyncAt: snap.syncedAt,
            lastUserSyncAttemptAt: attemptIso,
            lastUserSyncError: null,
            discoveredUserCount: discoveredCount,
            syncedUserCount: snap.syncedCount,
            userSyncRequestedAt: null,
            userSyncJob: completed,
          },
          result: completed,
        };
      }
    );

    await AuditService.log({
      companyId: terminal.companyId,
      userId: terminal.registeredByUserId,
      action: 'BIOMETRIC_DEVICE_USERS_SYNC',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        jobId: completedJob.jobId,
        deviceSerialNumber: terminal.deviceSerialNumber,
        discoveredCount,
        syncedCount: snap.syncedCount,
        bridgeDaemonRunning: isContinuousDaemon,
      },
    });

    return {
      success: true,
      terminalId: terminal.id,
      terminalName: terminal.name,
      discoveredCount,
      syncedCount: snap.syncedCount,
      syncedAt: snap.syncedAt,
      job: completedJob,
    };
  }

  /**
   * Deactivates a registered terminal, revoking its credentials and taking it offline immediately.
   * Enforces strict tenant isolation.
   */
  static async deactivateTerminal(
    actor: AuthUser,
    terminalId: string,
    correlationId?: string
  ): Promise<BiometricTerminalItem> {
    if (!actor || actor.role !== 'SUPER_ADMIN') {
      const err = new Error(
        'Access denied: only SUPER_ADMIN is authorized to deactivate biometric devices.'
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SUPER_ADMIN_REQUIRED';
      throw err;
    }

    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId: actor.companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
      action: 'WRITE',
      resourceName: 'biometric terminal',
    });

    if (!terminal.isActive && terminal.status === 'DEACTIVATED') {
      return this.mapToTerminalItem(terminal);
    }

    // Invalidate key immediately: set isActive = false, status = DEACTIVATED, and scramble apiKeyHash
    const scrambledHash = crypto
      .createHash('sha256')
      .update(`revoked_${terminal.id}_${Date.now()}_${crypto.randomBytes(16).toString('hex')}`)
      .digest('hex');

    const updated = await prisma.biometricTerminal.update({
      where: { id: terminal.id },
      data: {
        isActive: false,
        status: 'DEACTIVATED',
        apiKeyHash: scrambledHash,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
      bridgeConnected: false,
      syncRequestedAt: null,
      userSyncRequestedAt: null,
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BIOMETRIC_TERMINAL_DEACTIVATE',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        deviceSerialNumber: terminal.deviceSerialNumber,
        name: terminal.name,
        previousStatus: terminal.status,
      },
    });

    return this.mapToTerminalItem(updated);
  }

  /**
   * Rotates the high-entropy API key for an active terminal.
   * Immediately invalidates the old key and returns the new plaintext key exactly once.
   * Never logs or persists plaintext credentials. Enforces tenant isolation.
   */
  static async rotateTerminalKey(
    actor: AuthUser,
    terminalId: string,
    correlationId?: string
  ): Promise<CreateBiometricTerminalResponse> {
    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId: actor.companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
      action: 'WRITE',
      resourceName: 'biometric terminal',
    });

    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      const err = new Error('Cannot rotate API key for an inactive or deactivated terminal.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Generate new 256-bit cryptographically secure random API key
    const rawSecret = crypto.randomBytes(32).toString('hex');
    const plainApiKey = `bio_live_${rawSecret}`;
    const apiKeyHash = crypto.createHash('sha256').update(plainApiKey).digest('hex');
    const apiKeyPrefix = plainApiKey.slice(0, 12);

    const updated = await prisma.biometricTerminal.update({
      where: { id: terminal.id },
      data: {
        apiKeyHash,
        apiKeyPrefix,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    // Never log plainApiKey
    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BIOMETRIC_KEY_ROTATE',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        deviceSerialNumber: terminal.deviceSerialNumber,
        name: terminal.name,
        newApiKeyPrefix: apiKeyPrefix,
      },
    });

    return {
      terminal: this.mapToTerminalItem(updated),
      apiKey: plainApiKey,
    };
  }

  /**
   * Probes direct TCP reachability from the CoreERP server and cross-checks LAN Bridge telemetry.
   * Never fakes hardware connectivity when the terminal sits behind a private customer LAN.
   */
  static async testTerminalConnection(
    actor: AuthUser,
    terminalId: string,
    correlationId?: string
  ): Promise<TestBiometricConnectionResponse> {
    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId: actor.companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
      action: 'READ',
      resourceName: 'biometric terminal',
    });

    const checkedAt = new Date().toISOString();
    const telemetryMap = await this.readBridgeTelemetryMap(actor.companyId);
    const prevTelemetry = telemetryMap[terminal.id];

    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      const message = 'Terminal is deactivated. Re-register or activate a device before testing.';
      const updatedTel = await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
        lastTestConnectionAt: checkedAt,
        lastTestConnectionStatus: 'DEACTIVATED',
        lastTestConnectionMessage: message,
      });
      return {
        success: false,
        status: 'DEACTIVATED',
        checkedAt,
        latencyMs: null,
        message,
        terminal: this.mapToTerminalItem(terminal, updatedTel),
      };
    }

    if (!terminal.ipAddress || !isValidLanHost(terminal.ipAddress)) {
      const message = 'Terminal LAN IP address is not configured. Set a valid LAN IP (e.g. 192.168.1.201) and port 4370.';
      const updatedTel = await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
        lastTestConnectionAt: checkedAt,
        lastTestConnectionStatus: 'INVALID_CONFIG',
        lastTestConnectionMessage: message,
      });
      return {
        success: false,
        status: 'INVALID_CONFIG',
        checkedAt,
        latencyMs: null,
        message,
        terminal: this.mapToTerminalItem(terminal, updatedTel),
      };
    }

    // Attempt short TCP connect probe from CoreERP backend host
    const tcpProbe = await this.probeTcpPort(terminal.ipAddress, terminal.port || 4370, 2000);
    const bridgeFresh = this.isBridgeFresh(terminal, prevTelemetry);

    let status: BiometricConnectionTestStatus;
    let success: boolean;
    let message: string;

    if (tcpProbe.reachable) {
      status = 'TCP_REACHABLE';
      success = true;
      message = `Direct TCP port ${terminal.port} on ${terminal.ipAddress} is reachable (${tcpProbe.latencyMs}ms). Ensure Windows LAN Bridge is running for ZK protocol handshake & punch polling.`;
    } else if (bridgeFresh) {
      status = 'BRIDGE_MANAGED';
      success = true;
      message = `Windows LAN Bridge (${prevTelemetry?.bridgeHost || 'LAN host'}) is connected and reporting fresh heartbeats; CoreERP server cannot reach private LAN ${terminal.ipAddress}:${terminal.port} directly (${tcpProbe.errorCode || 'LAN isolated'}).`;
    } else {
      status = 'UNREACHABLE';
      success = false;
      message = `Cannot reach ${terminal.ipAddress}:${terminal.port} directly (${tcpProbe.errorCode || 'timeout'}) and no active Windows LAN Bridge heartbeat was received in the last 5 minutes.`;
    }

    const updatedTel = await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
      lastTestConnectionAt: checkedAt,
      lastTestConnectionStatus: status,
      lastTestConnectionMessage: message,
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'BIOMETRIC_TEST_CONNECTION',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        deviceSerialNumber: terminal.deviceSerialNumber,
        ipAddress: terminal.ipAddress,
        port: terminal.port,
        status,
        latencyMs: tcpProbe.latencyMs,
      },
    });

    return {
      success,
      status,
      checkedAt,
      latencyMs: tcpProbe.latencyMs,
      message,
      terminal: this.mapToTerminalItem(terminal, updatedTel),
    };
  }

  /**
   * Queues an immediate bridge poll request for this terminal AND runs server-side reconciliation
   * for any already ingested raw punches on this terminal.
   */
  static async triggerTerminalSync(
    actor: AuthUser,
    terminalId: string,
    options?: Omit<PunchReconciliationOptions, 'terminalId'>,
    correlationId?: string
  ): Promise<TriggerTerminalSyncResponse> {
    // Perform role, allowHistorical, strict date parsing, bounded historical range, and explicit scope
    // validation BEFORE terminal lookup, telemetry mutation, or any database access.
    validateReconciliationRequestPreDb(
      actor.companyId,
      {
        ...options,
        terminalId,
      },
      actor
    );

    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId: actor.companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
      action: 'WRITE',
      resourceName: 'biometric terminal',
    });

    const trimmedEmployeeId =
      typeof options?.employeeId === 'string' && options.employeeId.trim()
        ? options.employeeId.trim()
        : undefined;
    if (options?.employeeId !== undefined && !trimmedEmployeeId) {
      throw createBiometricSafetyError(
        'Targeted employeeId filter cannot be empty.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const branchCtx = BranchScopePolicy.getActorBranchContext(actor);

    if (trimmedEmployeeId) {
      const targetEmp = await prisma.employee.findFirst({
        where: { id: trimmedEmployeeId, companyId: actor.companyId },
        select: { id: true, branchId: true },
      });
      if (!targetEmp) {
        throw createBiometricSafetyError(
          'Selected employee record not found in this company.',
          404,
          'BIOMETRIC_TARGET_NOT_FOUND'
        );
      }
      if (!branchCtx.isCompanyWide) {
        BranchScopePolicy.assertCanAccessRecordBranch(actor, targetEmp.branchId, {
          action: 'WRITE',
          resourceName: 'employee biometric sync',
        });
      }
    }

    const trimmedPunchId =
      typeof options?.punchId === 'string' && options.punchId.trim()
        ? options.punchId.trim()
        : undefined;
    if (options?.punchId !== undefined && !trimmedPunchId) {
      throw createBiometricSafetyError(
        'Targeted punchId filter cannot be empty.',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (trimmedPunchId && !branchCtx.isCompanyWide) {
      const targetPunch = await prisma.rawPunchLog.findUnique({
        where: { id: trimmedPunchId },
        select: {
          id: true,
          companyId: true,
          terminalId: true,
          userEnrollmentId: true,
          matchedEmployeeId: true,
          terminal: { select: { id: true, branchId: true } },
          matchedEmployee: { select: { id: true, branchId: true } },
        },
      });
      if (!targetPunch || targetPunch.companyId !== actor.companyId) {
        throw createBiometricSafetyError(
          'Target biometric punch record not found in this company.',
          404,
          'BIOMETRIC_TARGET_NOT_FOUND'
        );
      }
      BranchScopePolicy.assertCanAccessRecordBranch(actor, targetPunch.terminal?.branchId, {
        action: 'WRITE',
        resourceName: 'biometric punch terminal',
      });
      if (targetPunch.matchedEmployeeId) {
        BranchScopePolicy.assertCanAccessRecordBranch(actor, targetPunch.matchedEmployee?.branchId, {
          action: 'WRITE',
          resourceName: 'employee biometric punch',
        });
      } else {
        const resolution = await BiometricMappingService.resolveEmployeeForPunch(
          actor.companyId,
          targetPunch.terminalId,
          targetPunch.userEnrollmentId
        );
        if (resolution.employee) {
          BranchScopePolicy.assertCanAccessRecordBranch(actor, resolution.employee.branchId, {
            action: 'WRITE',
            resourceName: 'employee biometric punch',
          });
        }
      }
    }

    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      const err = new Error('Cannot sync a deactivated biometric terminal.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Fail-closed live historical actor re-verification, timezone resolution, current-day clamping,
    // and clamped-window consistency check BEFORE mutating terminal telemetry or executing reconciliation.
    // Does NOT mint a trusted window token (F2/F6).
    const evaluatedWindow = await evaluateReconciliationWindow(
      actor.companyId,
      {
        ...options,
        terminalId: terminal.id,
      },
      actor
    );

    if (evaluatedWindow.emptyWindow) {
      throw createBiometricSafetyError(
        'Requested reconciliation time window is empty or reversed after enforcing the mandatory current-company-day bounds. No terminal telemetry or attendance state was modified.',
        400,
        'BIOMETRIC_EMPTY_RECONCILIATION_WINDOW'
      );
    }

    // Run target validation, mandatory historical audit authorization, and reconciliation
    // strictly BEFORE persisting syncRequestedAt telemetry or queuing a bridge poll (AUDIT-4).
    const reconciliation = await PunchReconciliationService.reconcilePendingPunches(
      actor.companyId,
      {
        terminalId: terminal.id,
        batchSize: options?.batchSize,
        retryErrors: options?.retryErrors,
        keepUnmappedPending: options?.keepUnmappedPending,
        userEnrollmentId: options?.userEnrollmentId,
        employeeId: options?.employeeId,
        punchId: options?.punchId,
        fromPunchTime: evaluatedWindow.effectiveFrom,
        toPunchTime: evaluatedWindow.effectiveTo,
        allowHistorical: options?.allowHistorical,
      },
      actor,
      correlationId
    );

    const syncRequestedAt = new Date().toISOString();
    const updatedTel = await this.upsertTerminalTelemetry(actor.companyId, terminal.id, {
      syncRequestedAt,
    });

    const bridgeFresh = this.isBridgeFresh(terminal, updatedTel);
    const message = bridgeFresh
      ? `Queued immediate LAN poll for Windows Bridge and reconciled ${reconciliation.totalEvaluated} pending raw punches.`
      : `Reconciled ${reconciliation.totalEvaluated} pending raw punches. Bridge pull is queued for when the Windows LAN Bridge reconnects.`;

    return {
      success: true,
      bridgeSyncQueued: true,
      syncRequestedAt,
      message,
      terminal: this.mapToTerminalItem(terminal, updatedTel),
      reconciliation,
    };
  }

  /**
   * Queues an explicit hardware user synchronization request for the LAN Bridge ONLY.
   * Never triggers attendance punch reconciliation.
   */
  static async triggerTerminalUserSync(
    actor: AuthUser,
    terminalId: string,
    correlationId?: string
  ): Promise<TriggerTerminalUserSyncResponse> {
    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId: actor.companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
      action: 'WRITE',
      resourceName: 'biometric terminal',
    });

    if (!terminal.isActive || terminal.status === 'DEACTIVATED') {
      const err = new Error('Cannot sync hardware users for a deactivated biometric terminal.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const now = new Date();
    const nowMs = now.getTime();
    const userSyncRequestedAt = now.toISOString();

    const [{ telemetry: updatedTel, result: jobOutcome }, deviceUsersMap] = await Promise.all([
      this.mutateTerminalTelemetry<{ job: BiometricUserSyncJob; deduplicated: boolean }>(
        actor.companyId,
        terminal.id,
        (prev) => {
          const evaluatedExisting = this.evaluateUserSyncJob(prev.userSyncJob, nowMs);
          if (
            evaluatedExisting &&
            (evaluatedExisting.status === 'QUEUED' || evaluatedExisting.status === 'RUNNING')
          ) {
            // Idempotent duplicate prevention: return the active job instead of creating a duplicate
            return {
              next: prev,
              result: { job: evaluatedExisting, deduplicated: true },
              persist: false,
            };
          }

          const newJob: BiometricUserSyncJob = {
            jobId: crypto.randomUUID(),
            status: 'QUEUED',
            requestedAt: userSyncRequestedAt,
            requestedByUserId: actor.userId || actor.id,
            claimedAt: null,
            startedAt: null,
            completedAt: null,
            timeoutAt: new Date(nowMs + USER_SYNC_QUEUE_TIMEOUT_MS).toISOString(),
            attempts: 0,
            maxAttempts: USER_SYNC_DEFAULT_MAX_ATTEMPTS,
            discoveredCount: null,
            syncedCount: null,
            error: null,
            bridgeHost: prev.bridgeHost || null,
          };

          return {
            next: {
              ...prev,
              userSyncRequestedAt,
              lastUserSyncError: null,
              userSyncJob: newJob,
            },
            result: { job: newJob, deduplicated: false },
          };
        }
      ),
      BiometricMappingService.readDeviceUsersMap(actor.companyId),
    ]);

    const deviceUsers: DeviceEnrolledUserItem[] = deviceUsersMap[terminal.id] || [];
    const bridgeFresh = this.isBridgeFresh(terminal, updatedTel);
    const { job, deduplicated } = jobOutcome;

    if (!deduplicated) {
      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId || actor.id,
        action: 'BIOMETRIC_DEVICE_USER_SYNC_QUEUED',
        entity: 'BiometricTerminal',
        entityId: terminal.id,
        correlationId,
        details: {
          jobId: job.jobId,
          deviceSerialNumber: terminal.deviceSerialNumber,
          name: terminal.name,
          userSyncRequestedAt: job.requestedAt,
        },
      });
    }

    const message = deduplicated
      ? `A hardware user sync job (${job.status}) is already active for "${terminal.name}". Waiting for the Windows LAN Bridge to complete it.`
      : bridgeFresh
      ? `Queued hardware user sync job for "${terminal.name}". The Windows LAN Bridge will automatically read enrolled users within seconds without running punch reconciliation.`
      : `Queued hardware user sync job for "${terminal.name}". The Windows LAN Bridge is currently offline — start or restore the bridge daemon to process this job automatically.`;

    return {
      success: true,
      bridgeUserSyncQueued: true,
      deduplicated,
      userSyncRequestedAt: job.requestedAt,
      message,
      job,
      terminal: this.mapToTerminalItem(terminal, updatedTel),
      deviceUsers,
    };
  }

  /**
   * Returns real-time user-sync job status, bridge status, physical device status, and synced users for a terminal.
   */
  static async getTerminalUserSyncStatus(
    companyId: string,
    terminalId: string,
    actor?: AuthUser
  ): Promise<TerminalUserSyncStatusResponse> {
    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId,
      },
      include: {
        registeredByUser: {
          select: { fullName: true },
        },
      },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (actor) {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
        action: 'READ',
        resourceName: 'biometric terminal',
      });
    }

    const [telemetryMap, deviceUsersMap] = await Promise.all([
      this.readBridgeTelemetryMap(companyId),
      BiometricMappingService.readDeviceUsersMap(companyId),
    ]);

    const mapped = this.mapToTerminalItem(terminal, telemetryMap[terminal.id]);
    return {
      terminalId: terminal.id,
      bridgeStatus: mapped.bridgeStatus || 'OFFLINE',
      deviceConnectionStatus: mapped.deviceConnectionStatus || 'DISCONNECTED',
      userSyncStatus: mapped.userSyncStatus || 'IDLE',
      job: mapped.userSyncJob || null,
      terminal: mapped,
      deviceUsers: deviceUsersMap[terminal.id] || [],
    };
  }

  /**
   * Lists the persisted hardware user snapshot for a single company-owned terminal.
   */
  static async getTerminalDeviceUsers(
    companyId: string,
    terminalId: string,
    actor?: AuthUser
  ): Promise<DeviceEnrolledUserItem[]> {
    const terminal = await prisma.biometricTerminal.findFirst({
      where: {
        id: terminalId,
        companyId,
      },
      select: { id: true, branchId: true },
    });

    if (!terminal) {
      const err = new Error('Biometric terminal not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (actor) {
      BranchScopePolicy.assertCanAccessRecordBranch(actor, terminal.branchId, {
        action: 'READ',
        resourceName: 'biometric terminal',
      });
    }

    const deviceUsersMap = await BiometricMappingService.readDeviceUsersMap(companyId);
    return deviceUsersMap[terminal.id] || [];
  }

  private static probeTcpPort(
    host: string,
    port: number,
    timeoutMs: number
  ): Promise<{ reachable: boolean; latencyMs: number | null; errorCode?: string }> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      const socket = net.createConnection({ host, port });

      const finish = (reachable: boolean, errorCode?: string) => {
        if (settled) return;
        settled = true;
        if (hardTimer) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        socket.setTimeout(0);
        socket.destroy();
        resolve({
          reachable,
          latencyMs: reachable ? Date.now() - startedAt : null,
          errorCode,
        });
      };

      hardTimer = setTimeout(() => finish(false, 'ETIMEDOUT'), timeoutMs + 50);
      if (typeof hardTimer.unref === 'function') {
        hardTimer.unref();
      }

      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false, 'ETIMEDOUT'));
      socket.on('error', (err: NodeJS.ErrnoException) => finish(false, err.code || err.message));
    });
  }

  /**
   * Ingests a batch of raw punch logs from an authenticated biometric terminal.
   * Guarantees strict idempotency and auditability without modifying finalized attendance.
   */
  static async ingestPunches(
    terminal: any,
    payload: BatchPunchSubmissionRequest,
    correlationId?: string
  ): Promise<BatchPunchSubmissionResponse> {
    if (!payload || !Array.isArray(payload.punches)) {
      const err = new Error('Payload must contain a "punches" array of biometric events.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      payload.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() &&
      terminal.deviceSerialNumber &&
      payload.deviceSerialNumber.trim() !== terminal.deviceSerialNumber
    ) {
      const mismatchMsg = `Device serial number mismatch during punch ingestion: expected '${terminal.deviceSerialNumber}', received '${payload.deviceSerialNumber.trim()}'.`;
      await this.upsertTerminalTelemetry(terminal.companyId, terminal.id, {
        lastConnectionError: mismatchMsg,
      });
      const err = new Error(mismatchMsg);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const { punches } = payload;
    if (punches.length > MAX_BATCH_PUNCHES) {
      const err = new Error(
        `Punch batch size (${punches.length}) exceeds the maximum allowed limit of ${MAX_BATCH_PUNCHES} events.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // 1. Pre-validate all punch items in batch (schema/timestamp validation)
    const validatedPunches: Array<{
      input: RawPunchEventInput;
      punchTime: Date;
      verifyType: BiometricVerifyType;
      inOutMode: PunchInOutMode;
      idempotencyKey: string;
    }> = [];

    for (let i = 0; i < punches.length; i++) {
      const p = punches[i];
      const enrollmentId = (p.userEnrollmentId || '').toString().trim();
      if (!enrollmentId) {
        const err = new Error(`Punch event at index ${i} is missing required 'userEnrollmentId'.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (!p.punchTime) {
        const err = new Error(`Punch event at index ${i} is missing required 'punchTime'.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const parsedPunchTime = new Date(p.punchTime);
      if (isNaN(parsedPunchTime.getTime())) {
        const err = new Error(
          `Punch event at index ${i} contains an invalid ISO-8601 timestamp ('${p.punchTime}').`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const verifyType: BiometricVerifyType = p.verifyType && VALID_VERIFY_TYPES.includes(p.verifyType)
        ? p.verifyType
        : 'FINGERPRINT';

      const inOutMode: PunchInOutMode = p.inOutMode && VALID_IN_OUT_MODES.includes(p.inOutMode)
        ? p.inOutMode
        : 'CHECK_IN';

      // Deterministic idempotency key calculation:
      // If terminal provided stable devicePunchId: terminalId:devicePunchId
      // Otherwise: SHA-256 hash of companyId:terminalId:enrollmentId:isoTime:inOutMode
      let idempotencyKey: string;
      if (p.devicePunchId && p.devicePunchId.toString().trim()) {
        idempotencyKey = `${terminal.id}:${p.devicePunchId.toString().trim()}`;
      } else {
        const rawKeySource = `${terminal.companyId}:${terminal.id}:${enrollmentId}:${parsedPunchTime.toISOString()}:${inOutMode}`;
        idempotencyKey = crypto.createHash('sha256').update(rawKeySource).digest('hex').slice(0, 64);
      }

      validatedPunches.push({
        input: { ...p, userEnrollmentId: enrollmentId },
        punchTime: parsedPunchTime,
        verifyType,
        inOutMode,
        idempotencyKey,
      });
    }

    // 2. P0-B Fail-Closed Company Timezone & Mandatory Current-Day Bounds (Lower Cutoff + Upper Bound)
    // Resolves authoritative Company.timezone and NEVER falls back to UTC.
    const companyTimezone = await resolveStrictCompanyTimezone(terminal.companyId, prisma);
    const ingestionNow = new Date();
    const ingestionCutoffUtc = computeCurrentLocalDayStartUtc(companyTimezone, ingestionNow);
    const ingestionUpperBoundUtc = computeCurrentDayUpperBoundUtc(companyTimezone, ingestionNow);
    const effectiveCutoffIso = ingestionCutoffUtc.toISOString();
    const effectiveUpperBoundIso = ingestionUpperBoundUtc.toISOString();

    if (punches.length === 0) {
      return {
        success: true,
        totalReceived: 0,
        inserted: 0,
        duplicates: 0,
        rejectedHistorical: 0,
        rejectedFuture: 0,
        unmappedEmployees: 0,
        effectiveCutoffIso,
        effectiveUpperBoundIso,
        companyTimezone,
        terminalId: terminal.id,
        terminalName: terminal.name,
      };
    }

    // 3. Enforce BOTH current-day lower cutoff AND current-day upper bound BEFORE queue persistence:
    // - Punches strictly older than current company-local day start are rejected as historical.
    // - Punches strictly later than min(local day end, serverNow + clockSkew) are rejected as future-dated.
    const eligiblePunches: typeof validatedPunches = [];
    let rejectedHistoricalCount = 0;
    let rejectedFutureCount = 0;

    for (const vp of validatedPunches) {
      const punchMs = vp.punchTime.getTime();
      if (punchMs < ingestionCutoffUtc.getTime()) {
        rejectedHistoricalCount++;
      } else if (punchMs > ingestionUpperBoundUtc.getTime()) {
        rejectedFutureCount++;
      } else {
        eligiblePunches.push(vp);
      }
    }

    let insertedCount = 0;
    let duplicateCount = 0;
    let unmappedCount = 0;
    const punchesToCreate: any[] = [];

    if (eligiblePunches.length > 0) {
      // 4. Batch query existing idempotency keys to detect duplicates for eligible current-day punches
      const incomingKeys = eligiblePunches.map((vp) => vp.idempotencyKey);
      const existingLogs = await prisma.rawPunchLog.findMany({
        where: {
          companyId: terminal.companyId,
          idempotencyKey: { in: incomingKeys },
        },
        select: { idempotencyKey: true },
      });
      const existingKeySet = new Set(existingLogs.map((l) => l.idempotencyKey));

      // 5. Batch resolve active employees via terminal-scoped biometric mappings (+ legacy fallback)
      const enrollmentIds = [...new Set(eligiblePunches.map((vp) => vp.input.userEnrollmentId))];
      const employeeMap = await BiometricMappingService.resolveBatchForTerminal(
        terminal.companyId,
        terminal.id,
        enrollmentIds
      );

      // 6. Prepare eligible current-day PENDING rows for atomic insertion and scoped auto-reconciliation
      for (const vp of eligiblePunches) {
        if (existingKeySet.has(vp.idempotencyKey)) {
          duplicateCount++;
          continue;
        }

        const matchedEmpId = employeeMap.get(vp.input.userEnrollmentId) || null;
        if (!matchedEmpId) {
          unmappedCount++;
        }

        punchesToCreate.push({
          companyId: terminal.companyId,
          terminalId: terminal.id,
          devicePunchId: vp.input.devicePunchId ? vp.input.devicePunchId.toString().trim() : null,
          userEnrollmentId: vp.input.userEnrollmentId,
          punchTime: vp.punchTime,
          verifyType: vp.verifyType,
          inOutMode: vp.inOutMode,
          syncStatus: 'PENDING',
          rawPayload: JSON.stringify(vp.input),
          idempotencyKey: vp.idempotencyKey,
          matchedEmployeeId: matchedEmpId,
        });

        // Mark key in set to handle duplicate items within the SAME batch
        existingKeySet.add(vp.idempotencyKey);
        insertedCount++;
      }
    }

    let newlyInsertedPunchIds: string[] = [];

    if (punchesToCreate.length > 0) {
      // Execute batch insert and terminal update in an atomic transaction.
      // Prefer Prisma 6 createManyAndReturn(..., skipDuplicates: true) to capture the EXACT
      // newly inserted current-day RawPunchLog IDs atomically from PostgreSQL.
      let actualInserted = punchesToCreate.length;

      const txResult = await prisma.$transaction(async (tx) => {
        const hasMockedCreateMany =
          typeof (tx.rawPunchLog.createMany as { mock?: unknown })?.mock === 'object';
        const hasMockedCreateManyAndReturn =
          typeof ((tx.rawPunchLog as { createManyAndReturn?: { mock?: unknown } }).createManyAndReturn)
            ?.mock === 'object';
        const canUseCreateManyAndReturn =
          typeof (tx.rawPunchLog as { createManyAndReturn?: unknown }).createManyAndReturn === 'function' &&
          (!hasMockedCreateMany || hasMockedCreateManyAndReturn);

        let resultCount = punchesToCreate.length;
        let returnedIds: string[] | null = null;
        let returnedUnmappedCount: number | null = null;

        if (canUseCreateManyAndReturn) {
          const insertedRows = await tx.rawPunchLog.createManyAndReturn({
            data: punchesToCreate,
            skipDuplicates: true,
            select: { id: true, matchedEmployeeId: true },
          });
          const validRows = Array.isArray(insertedRows)
            ? insertedRows.filter((r) => r && typeof r.id === 'string' && r.id.length > 0)
            : [];
          returnedIds = validRows.map((r) => r.id);
          resultCount = returnedIds.length;
          // Compute exact unmapped count from rows that actually survived skipDuplicates.
          // If a unit-test mock omits matchedEmployeeId on returned rows, fall back gracefully.
          if (
            validRows.length === 0 ||
            validRows.some((r) => Object.prototype.hasOwnProperty.call(r, 'matchedEmployeeId'))
          ) {
            returnedUnmappedCount = validRows.filter((r) => !r.matchedEmployeeId).length;
          }
        } else {
          const createResult = await tx.rawPunchLog.createMany({
            data: punchesToCreate,
            skipDuplicates: true,
          });
          if (createResult && typeof (createResult as { count?: number }).count === 'number') {
            resultCount = (createResult as { count: number }).count;
          }
        }

        await tx.biometricTerminal.update({
          where: { id: terminal.id },
          data: {
            lastSyncAt: new Date(),
            lastHeartbeatAt: new Date(),
            status: 'ONLINE',
          },
        });

        return {
          count: resultCount,
          ids: returnedIds,
          unmappedCount: returnedUnmappedCount,
        };
      });

      actualInserted = txResult.count;
      const concurrentConflictDuplicates = Math.max(0, punchesToCreate.length - actualInserted);
      insertedCount = actualInserted;
      duplicateCount += concurrentConflictDuplicates;

      if (txResult.unmappedCount !== null) {
        unmappedCount = txResult.unmappedCount;
      } else if (actualInserted === 0) {
        unmappedCount = 0;
      } else if (concurrentConflictDuplicates > 0) {
        unmappedCount = Math.min(unmappedCount, actualInserted);
      }

      if (txResult.ids !== null) {
        newlyInsertedPunchIds = txResult.ids;
      }
    } else {
      // Refresh terminal heartbeat status without persisting historical punches
      await prisma.biometricTerminal.update({
        where: { id: terminal.id },
        data: {
          lastHeartbeatAt: new Date(),
          status: 'ONLINE',
        },
      });
    }

    // 7. Automatically reconcile ONLY the exact newly inserted current-day punch IDs.
    // Raw punches are ALREADY durably committed: never abort ingestion ACK if reconciliation fails.
    let reconciliationSummary: BatchPunchReconciliationSummary = {
      attempted: 0,
      processed: 0,
      pending: 0,
      ignored: 0,
      errors: 0,
      failed: false,
      errorMessage: null,
    };

    if (newlyInsertedPunchIds.length > 0) {
      try {
        const rec = await PunchReconciliationService.reconcileIngestedPunchesByIds(
          terminal.companyId,
          terminal.id,
          newlyInsertedPunchIds,
          correlationId
        );
        const firstErrMsg =
          rec.errors > 0
            ? redactSensitiveText(
                rec.results.find((r) => r.status === 'ERROR')?.message ||
                  `${rec.errors} punch(es) failed automatic reconciliation.`
              )
            : null;
        reconciliationSummary = {
          attempted: newlyInsertedPunchIds.length,
          processed: rec.processed,
          pending: rec.pending,
          ignored: rec.ignored,
          errors: rec.errors,
          failed: rec.errors > 0,
          errorMessage: firstErrMsg,
        };
      } catch (recErr: unknown) {
        const safeRecErr = redactSensitiveText(
          (recErr as Error)?.message || 'Automatic punch reconciliation failed unexpectedly.'
        );
        reconciliationSummary = {
          attempted: newlyInsertedPunchIds.length,
          processed: 0,
          pending: newlyInsertedPunchIds.length,
          ignored: 0,
          errors: newlyInsertedPunchIds.length,
          failed: true,
          errorMessage: safeRecErr,
        };
      }
    }

    const nowIso = new Date().toISOString();
    const telemetryUpdate: Partial<TerminalBridgeTelemetry> = {
      bridgeConnected: true,
      bridgeHost: payload.bridgeHost?.trim() || undefined,
      bridgeVersion: payload.bridgeVersion?.trim() || undefined,
      lastBridgeHeartbeatAt: nowIso,
      lastSyncAttemptAt: nowIso,
      lastProcessedPunchCount: insertedCount,
      lastConnectionError: null,
      syncRequestedAt: null,
    };
    if (newlyInsertedPunchIds.length > 0) {
      telemetryUpdate.lastAutoReconcileAt = nowIso;
      telemetryUpdate.lastAutoReconcileError = reconciliationSummary.failed
        ? reconciliationSummary.errorMessage || 'Automatic punch reconciliation failed.'
        : null;
    }
    await this.upsertTerminalTelemetry(terminal.companyId, terminal.id, telemetryUpdate);

    await AuditService.log({
      companyId: terminal.companyId,
      userId: terminal.registeredByUserId,
      action: 'BIOMETRIC_PUNCH_INGEST',
      entity: 'BiometricTerminal',
      entityId: terminal.id,
      correlationId,
      details: {
        totalReceived: punches.length,
        inserted: insertedCount,
        duplicates: duplicateCount,
        rejectedHistorical: rejectedHistoricalCount,
        rejectedFuture: rejectedFutureCount,
        unmappedEmployees: unmappedCount,
        companyTimezone,
        effectiveCutoffIso,
        effectiveUpperBoundIso,
        reconciliation: reconciliationSummary,
      },
    });

    return {
      success: true,
      totalReceived: punches.length,
      inserted: insertedCount,
      duplicates: duplicateCount,
      rejectedHistorical: rejectedHistoricalCount,
      rejectedFuture: rejectedFutureCount,
      unmappedEmployees: unmappedCount,
      effectiveCutoffIso,
      effectiveUpperBoundIso,
      companyTimezone,
      terminalId: terminal.id,
      terminalName: terminal.name,
      reconciliation: reconciliationSummary,
    };
  }

  /**
   * Read-only operational health & diagnostics snapshot for the entire biometric + auto-checkout pipeline.
   * Exposes explicit health states without leaking API keys, password hashes, DPAPI blobs, or DB URLs.
   */
  static async getBiometricHealthDiagnostics(
    companyId: string,
    actor: AuthUser
  ): Promise<BiometricHealthDiagnosticsResponse> {
    if (!actor || typeof actor !== 'object' || !actor.role) {
      throw new BranchScopeError(
        'Access denied: authenticated company-wide administrator is required to view biometric health diagnostics.',
        403,
        'COMPANY_WIDE_ROLE_REQUIRED'
      );
    }
    BranchScopePolicy.assertCompanyWideOnly(actor, 'view biometric health diagnostics');
    if (actor.companyId !== companyId) {
      throw new BranchScopeError(
        'Access denied: cannot view biometric health diagnostics outside your assigned company.',
        403,
        'CROSS_BRANCH_ACCESS_FORBIDDEN'
      );
    }
    const now = new Date();
    const checkedAt = now.toISOString();

    const [terminals, telemetryMap] = await Promise.all([
      prisma.biometricTerminal.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        include: {
          registeredByUser: {
            select: { fullName: true },
          },
        },
      }),
      this.readBridgeTelemetryMap(companyId),
    ]);

    let companyTimezone: string | null = null;
    let currentDayStartUtc: Date | null = null;
    let currentDayUpperBoundUtc: Date | null = null;
    try {
      companyTimezone = await resolveStrictCompanyTimezone(companyId, prisma);
      currentDayStartUtc = computeCurrentLocalDayStartUtc(companyTimezone, now);
      currentDayUpperBoundUtc = computeCurrentDayUpperBoundUtc(companyTimezone, now);
    } catch {
      companyTimezone = null;
    }

    let historicalPendingIgnoredCount = 0;
    let recentReconciliationErrors: BiometricHealthDiagnosticsResponse['recentReconciliationErrors'] = [];

    const terminalItems: BiometricTerminalHealthItem[] = [];
    let totalCurrentPending = 0;
    let totalCurrentPendingMapped = 0;
    let totalCurrentPendingUnmapped = 0;
    let totalCurrentErrors = 0;
    let totalCurrentProcessed = 0;

    if (currentDayStartUtc && currentDayUpperBoundUtc && typeof prisma.rawPunchLog?.count === 'function') {
      historicalPendingIgnoredCount = await prisma.rawPunchLog.count({
        where: {
          companyId,
          syncStatus: 'PENDING',
          punchTime: { lt: currentDayStartUtc },
        },
      });

      if (typeof prisma.rawPunchLog?.findMany === 'function') {
        const errRows = await prisma.rawPunchLog.findMany({
          where: {
            companyId,
            syncStatus: 'ERROR',
            punchTime: { gte: currentDayStartUtc, lte: currentDayUpperBoundUtc },
          },
          orderBy: [{ updatedAt: 'desc' }],
          take: 10,
          select: {
            id: true,
            terminalId: true,
            userEnrollmentId: true,
            punchTime: true,
            errorMessage: true,
            updatedAt: true,
          },
        });
        recentReconciliationErrors = (errRows || []).map((r) => ({
          punchId: r.id,
          terminalId: r.terminalId,
          userEnrollmentId: r.userEnrollmentId,
          punchTime: r.punchTime instanceof Date ? r.punchTime.toISOString() : new Date(r.punchTime).toISOString(),
          errorMessage: r.errorMessage ? redactSensitiveText(r.errorMessage) : null,
          updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : new Date(r.updatedAt).toISOString(),
        }));
      }
    }

    for (const t of terminals) {
      const tel = telemetryMap[t.id];
      const mapped = this.mapToTerminalItem(t, tel);

      let tPending = 0;
      let tPendingMapped = 0;
      let tPendingUnmapped = 0;
      let tErrors = 0;
      let tProcessed = 0;

      if (currentDayStartUtc && currentDayUpperBoundUtc && typeof prisma.rawPunchLog?.count === 'function') {
        const dayBounds = { gte: currentDayStartUtc, lte: currentDayUpperBoundUtc };
        [tPending, tPendingMapped, tErrors, tProcessed] = await Promise.all([
          prisma.rawPunchLog.count({
            where: { companyId, terminalId: t.id, syncStatus: 'PENDING', punchTime: dayBounds },
          }),
          prisma.rawPunchLog.count({
            where: {
              companyId,
              terminalId: t.id,
              syncStatus: 'PENDING',
              matchedEmployeeId: { not: null },
              punchTime: dayBounds,
            },
          }),
          prisma.rawPunchLog.count({
            where: { companyId, terminalId: t.id, syncStatus: 'ERROR', punchTime: dayBounds },
          }),
          prisma.rawPunchLog.count({
            where: { companyId, terminalId: t.id, syncStatus: 'PROCESSED', punchTime: dayBounds },
          }),
        ]);
        tPendingUnmapped = Math.max(0, tPending - tPendingMapped);
      }

      totalCurrentPending += tPending;
      totalCurrentPendingMapped += tPendingMapped;
      totalCurrentPendingUnmapped += tPendingUnmapped;
      totalCurrentErrors += tErrors;
      totalCurrentProcessed += tProcessed;

      const syncMode: 'USER_SYNC_ONLY' | 'FULL' | 'UNKNOWN' =
        tel?.syncMode === 'FULL' || tel?.syncMode === 'USER_SYNC_ONLY' ? tel.syncMode : 'UNKNOWN';
      const punchSyncBlocked =
        tel?.punchSyncBlocked === true || syncMode === 'USER_SYNC_ONLY';
      const punchPollingEnabled =
        t.isActive && syncMode === 'FULL' && !punchSyncBlocked;
      const bridgeConnected = mapped.bridgeConnected === true;
      const deviceReachable = mapped.deviceReachable === true;

      let healthState: BiometricHealthState = 'Healthy';
      if (!t.isActive || !bridgeConnected || !deviceReachable) {
        healthState = 'Disconnected';
      } else if (punchSyncBlocked) {
        healthState = 'Blocked';
      } else if (tErrors > 0 || Boolean(tel?.lastAutoReconcileError)) {
        healthState = 'Reconciliation Failed';
      } else if (tPendingMapped > 0 || (tel?.pendingQueueSize ?? 0) > 0) {
        healthState = 'Reconciliation Pending';
      } else if (
        Boolean(mapped.lastConnectionError) ||
        tPendingUnmapped > 0 ||
        syncMode === 'UNKNOWN'
      ) {
        healthState = 'Degraded';
      }

      terminalItems.push({
        terminalId: t.id,
        name: t.name,
        deviceSerialNumber: t.deviceSerialNumber,
        ipAddress: t.ipAddress,
        port: t.port,
        isActive: t.isActive,
        healthState,
        bridgeStatus: mapped.bridgeStatus || 'OFFLINE',
        bridgeConnected,
        bridgeHost: mapped.bridgeHost ?? null,
        bridgeVersion: mapped.bridgeVersion ?? null,
        deviceConnectionStatus: mapped.deviceConnectionStatus || 'DISCONNECTED',
        deviceReachable,
        syncMode,
        punchPollingEnabled,
        punchSyncBlocked,
        punchSyncBlockReason:
          tel?.punchSyncBlockReason ??
          (syncMode === 'USER_SYNC_ONLY'
            ? 'Bridge syncMode is USER_SYNC_ONLY; punch polling is disabled.'
            : null),
        effectiveCutoffIso: tel?.effectiveCutoffIso ?? (currentDayStartUtc ? currentDayStartUtc.toISOString() : null),
        lastDeviceContactAt: mapped.lastDeviceContactAt ?? null,
        lastHeartbeatAt: mapped.lastHeartbeatAt ?? null,
        lastSyncAt: mapped.lastSyncAt ?? null,
        lastSyncAttemptAt: mapped.lastSyncAttemptAt ?? null,
        lastSyncedPunchTimeIso: tel?.lastSyncedPunchTimeIso ?? null,
        latestPulledPunchTimeIso: tel?.latestPulledPunchTimeIso ?? null,
        lastPulledRecordCount: tel?.lastPulledRecordCount ?? null,
        lastProcessedPunchCount: mapped.lastProcessedPunchCount ?? 0,
        lastUploadedPunchCount: tel?.lastUploadedPunchCount ?? null,
        lastDuplicatePunchCount: tel?.lastDuplicatePunchCount ?? null,
        lastFilteredHistoricalCount: tel?.lastFilteredHistoricalCount ?? null,
        lastSkippedBeforeWatermarkCount: tel?.lastSkippedBeforeWatermarkCount ?? null,
        lastSkippedDuplicateCount: tel?.lastSkippedDuplicateCount ?? null,
        pendingQueueSize: tel?.pendingQueueSize ?? null,
        currentDayRawPunchesPending: tPending,
        currentDayRawPunchesPendingMapped: tPendingMapped,
        currentDayRawPunchesPendingUnmapped: tPendingUnmapped,
        currentDayRawPunchesErrors: tErrors,
        currentDayRawPunchesProcessed: tProcessed,
        lastAutoReconcileAt: tel?.lastAutoReconcileAt ?? null,
        lastAutoReconcileError: tel?.lastAutoReconcileError
          ? redactSensitiveText(tel.lastAutoReconcileError)
          : null,
        lastConnectionError: mapped.lastConnectionError
          ? redactSensitiveText(mapped.lastConnectionError)
          : null,
      });
    }

    const activeTerminals = terminalItems.filter((t) => t.isActive);
    const rawSchedulerStatus = defaultAutoCheckoutScheduler.getStatus();
    const autoCheckoutScheduler = {
      ...rawSchedulerStatus,
      lastError: rawSchedulerStatus.lastError
        ? redactSensitiveText(rawSchedulerStatus.lastError)
        : null,
    };

    // Priority order for aggregate operational health state:
    // Disconnected > Blocked > Reconciliation Failed > Reconciliation Pending > Degraded > Healthy
    let overallHealthState: BiometricHealthState = 'Healthy';
    if (!companyTimezone) {
      overallHealthState = 'Degraded';
    }
    if (activeTerminals.some((t) => t.healthState === 'Degraded')) {
      overallHealthState = 'Degraded';
    }
    if (autoCheckoutScheduler.dbUnavailable || Boolean(autoCheckoutScheduler.lastError)) {
      overallHealthState = 'Degraded';
    }
    if (activeTerminals.some((t) => t.healthState === 'Reconciliation Pending')) {
      overallHealthState = 'Reconciliation Pending';
    }
    if (activeTerminals.some((t) => t.healthState === 'Reconciliation Failed')) {
      overallHealthState = 'Reconciliation Failed';
    }
    if (activeTerminals.some((t) => t.healthState === 'Blocked')) {
      overallHealthState = 'Blocked';
    }
    if (activeTerminals.some((t) => t.healthState === 'Disconnected')) {
      overallHealthState = 'Disconnected';
    }

    return {
      checkedAt,
      overallHealthState,
      companyTimezone,
      currentDayStartUtc: currentDayStartUtc ? currentDayStartUtc.toISOString() : null,
      currentDayUpperBoundUtc: currentDayUpperBoundUtc ? currentDayUpperBoundUtc.toISOString() : null,
      summary: {
        totalTerminals: terminalItems.length,
        activeTerminals: activeTerminals.length,
        healthyTerminals: activeTerminals.filter((t) => t.healthState === 'Healthy').length,
        blockedTerminals: activeTerminals.filter((t) => t.healthState === 'Blocked').length,
        disconnectedTerminals: activeTerminals.filter((t) => t.healthState === 'Disconnected').length,
        currentDayRawPunchesPending: totalCurrentPending,
        currentDayRawPunchesPendingMapped: totalCurrentPendingMapped,
        currentDayRawPunchesPendingUnmapped: totalCurrentPendingUnmapped,
        currentDayRawPunchesErrors: totalCurrentErrors,
        currentDayRawPunchesProcessed: totalCurrentProcessed,
        historicalPendingIgnoredCount,
      },
      terminals: terminalItems,
      recentReconciliationErrors,
      autoCheckoutScheduler,
    };
  }
}
