import { NormalizedPunchEvent } from './types.js';
import { redactSensitiveText } from './logger.js';

export interface HeartbeatPayload {
  firmwareVersion?: string;
  platform?: string;
  fingerprintAlgorithm?: string;
  deviceSerialNumber: string;
  bridgeConnected: boolean;
  bridgeHost: string;
  bridgeVersion: string;
  bridgePid?: number;
  deviceReachable?: boolean;
  lastDeviceContactAt?: string | null;
  lastConnectionError?: string | null;
  lastProcessedPunchCount?: number;
  lastSyncAttemptAt?: string;
  lastSyncAt?: string;
  syncMode?: 'USER_SYNC_ONLY' | 'FULL';
  punchSyncBlocked?: boolean;
  punchSyncBlockReason?: string | null;
  effectiveCutoffIso?: string | null;
  pendingQueueSize?: number;
  lastFilteredHistoricalCount?: number;
  lastSkippedBeforeWatermarkCount?: number;
  lastSkippedDuplicateCount?: number;
  lastPulledRecordCount?: number;
  lastUploadedPunchCount?: number;
  lastDuplicatePunchCount?: number;
  lastSyncedPunchTimeIso?: string | null;
  latestPulledPunchTimeIso?: string | null;
  lastUserSyncAt?: string | null;
  lastUserSyncAttemptAt?: string | null;
  lastUserSyncError?: string | null;
  discoveredUserCount?: number | null;
  syncedUserCount?: number | null;
  deviceUsers?: Array<{
    uid?: number;
    enrollmentId: string;
    name?: string | null;
    cardNo?: string | null;
  }>;
}

export interface PendingUserSyncJobInfo {
  jobId: string;
  requestedAt: string;
  attempts: number;
  maxAttempts: number;
  timeoutAt: string;
}

export interface HeartbeatResult {
  success: boolean;
  serverTime: string;
  terminalId: string;
  terminalName: string;
  status: string;
  bridgeStatus?: 'ONLINE' | 'OFFLINE';
  deviceConnectionStatus?: 'CONNECTED' | 'DISCONNECTED' | 'DEACTIVATED';
  syncRequested?: boolean;
  syncRequestedAt?: string | null;
  userSyncRequested?: boolean;
  userSyncRequestedAt?: string | null;
  pendingUserSyncJob?: PendingUserSyncJobInfo | null;
}

export interface UserSyncJobDescriptor {
  jobId: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCESS' | 'FAILED';
  requestedAt: string;
  claimedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  timeoutAt: string;
  attempts: number;
  maxAttempts: number;
  discoveredCount?: number | null;
  syncedCount?: number | null;
  error?: string | null;
  bridgeHost?: string | null;
}

export interface ClaimUserSyncJobResult {
  success: boolean;
  claimed: boolean;
  terminalId: string;
  job: UserSyncJobDescriptor | null;
}

export interface ReportUserSyncJobFailurePayload {
  jobId?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
  error: string;
  retryable?: boolean;
  deviceReachable?: boolean;
}

export interface ReportUserSyncJobFailureResult {
  success: boolean;
  terminalId: string;
  job: UserSyncJobDescriptor | null;
}

export interface UserSyncPayload {
  jobId?: string;
  bridgeDaemonRunning?: boolean;
  deviceUsers: Array<{
    uid?: number;
    enrollmentId: string;
    name?: string | null;
    cardNo?: string | null;
  }>;
  discoveredCount?: number;
  discoveredAt?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
}

export interface UserSyncResult {
  success: boolean;
  terminalId: string;
  terminalName: string;
  discoveredCount: number;
  syncedCount: number;
  syncedAt: string;
  job?: UserSyncJobDescriptor | null;
}

export interface BatchSubmitResult {
  success: boolean;
  totalReceived: number;
  inserted: number;
  duplicates: number;
  unmappedEmployees: number;
  terminalId: string;
  terminalName: string;
  reconciliation?: {
    attempted: number;
    processed: number;
    pending: number;
    ignored: number;
    errors: number;
    failed: boolean;
    errorMessage?: string | null;
  };
}

export class CoreErpApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly isAuthError: boolean;
  readonly isRetryable: boolean;

  constructor(message: string, statusCode: number, code = 'API_ERROR') {
    super(redactSensitiveText(message));
    this.name = 'CoreErpApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.isAuthError = statusCode === 401 || statusCode === 403;
    this.isRetryable = statusCode === 0 || statusCode === 429 || statusCode >= 500;
  }
}

export interface ICoreErpClient {
  sendHeartbeat(apiKey: string, serialNumber: string, payload: HeartbeatPayload): Promise<HeartbeatResult>;
  submitPunches(
    apiKey: string,
    serialNumber: string,
    punches: NormalizedPunchEvent[],
    meta?: { bridgeHost?: string; bridgeVersion?: string }
  ): Promise<BatchSubmitResult>;
  syncUsers(
    apiKey: string,
    serialNumber: string,
    payload: UserSyncPayload
  ): Promise<UserSyncResult>;
  claimUserSyncJob?(
    apiKey: string,
    serialNumber: string,
    meta?: { bridgeHost?: string; bridgeVersion?: string }
  ): Promise<ClaimUserSyncJobResult>;
  reportUserSyncJobFailure?(
    apiKey: string,
    serialNumber: string,
    payload: ReportUserSyncJobFailurePayload
  ): Promise<ReportUserSyncJobFailureResult>;
}

export class CoreErpHttpClient implements ICoreErpClient {
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(baseUrl: string, requestTimeoutMs = 15000) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async sendHeartbeat(apiKey: string, serialNumber: string, payload: HeartbeatPayload): Promise<HeartbeatResult> {
    return this.postJson<HeartbeatResult>('/api/biometric/heartbeat', apiKey, serialNumber, payload);
  }

  async submitPunches(
    apiKey: string,
    serialNumber: string,
    punches: NormalizedPunchEvent[],
    meta?: { bridgeHost?: string; bridgeVersion?: string }
  ): Promise<BatchSubmitResult> {
    return this.postJson<BatchSubmitResult>('/api/biometric/punches', apiKey, serialNumber, {
      punches,
      deviceSerialNumber: serialNumber,
      bridgeHost: meta?.bridgeHost,
      bridgeVersion: meta?.bridgeVersion,
    });
  }

  async claimUserSyncJob(
    apiKey: string,
    serialNumber: string,
    meta?: { bridgeHost?: string; bridgeVersion?: string }
  ): Promise<ClaimUserSyncJobResult> {
    return this.postJson<ClaimUserSyncJobResult>('/api/biometric/users/jobs/claim', apiKey, serialNumber, {
      deviceSerialNumber: serialNumber,
      bridgeHost: meta?.bridgeHost,
      bridgeVersion: meta?.bridgeVersion,
    });
  }

  async reportUserSyncJobFailure(
    apiKey: string,
    serialNumber: string,
    payload: ReportUserSyncJobFailurePayload
  ): Promise<ReportUserSyncJobFailureResult> {
    return this.postJson<ReportUserSyncJobFailureResult>('/api/biometric/users/jobs/fail', apiKey, serialNumber, {
      jobId: payload.jobId,
      deviceSerialNumber: serialNumber,
      bridgeHost: payload.bridgeHost,
      bridgeVersion: payload.bridgeVersion,
      error: redactSensitiveText(payload.error),
      retryable: payload.retryable,
      deviceReachable: payload.deviceReachable,
    });
  }

  async syncUsers(
    apiKey: string,
    serialNumber: string,
    payload: UserSyncPayload
  ): Promise<UserSyncResult> {
    return this.postJson<UserSyncResult>('/api/biometric/users', apiKey, serialNumber, {
      jobId: payload.jobId,
      bridgeDaemonRunning: payload.bridgeDaemonRunning,
      deviceUsers: payload.deviceUsers,
      deviceSerialNumber: serialNumber,
      discoveredCount: payload.discoveredCount ?? payload.deviceUsers.length,
      discoveredAt: payload.discoveredAt,
      bridgeHost: payload.bridgeHost,
      bridgeVersion: payload.bridgeVersion,
    });
  }

  private async postJson<T>(
    endpointPath: string,
    apiKey: string,
    serialNumber: string,
    body: unknown
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Api-Key': apiKey,
          'X-Device-Serial': serialNumber,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await response.text();
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const message = parsed?.error?.message || `HTTP ${response.status} from CoreERP (${endpointPath})`;
        const code = parsed?.error?.code || `HTTP_${response.status}`;
        throw new CoreErpApiError(message, response.status, code);
      }

      return parsed as T;
    } catch (err: unknown) {
      if (err instanceof CoreErpApiError) {
        throw err;
      }
      const message = (err as Error)?.name === 'AbortError'
        ? `CoreERP request timed out after ${this.requestTimeoutMs}ms (${endpointPath})`
        : `Network error calling CoreERP (${endpointPath}): ${(err as Error)?.message || 'unknown error'}`;
      throw new CoreErpApiError(message, 0, 'NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }
}
