/**
 * CoreERP Phase 2C — Secure Web Push Delivery Engine
 *
 * Delivers real-time RFC 8030 / RFC 8291 (aes128gcm) / RFC 8292 (VAPID ES256)
 * Web Push alerts for newly created biometric Check-in / Check-out notifications:
 * - Reuses Phase 2A encrypted PushSubscription rows & PushSubscriptionCryptoService.
 * - Decrypts endpoint, p256dh, and auth ONLY immediately before delivery; never logs secrets.
 * - Uses shared hardened PushHttpsTransport (socket-level DNS IP pinning, TLS SNI/cert
 *   verification, zero-redirect enforcement, bounded timeouts, bounded concurrency).
 * - Enforces BIOMETRIC_PUSH_MAX_AGE_MINUTES (default 30) and PUSH_TTL_SECONDS (default 900).
 * - Triggers ONLY when in-app notification creation reports `created === true`.
 * - Deactivates 404/410 and security-violating endpoints, applies bounded retry/backoff for
 *   transient errors, and isolates all failures from biometric reconciliation and in-app alerts.
 */

import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import {
  PushSubscriptionCryptoService,
  type DecryptedPushSubscriptionMaterial,
} from '../security/push-subscription-crypto.service.js';
import {
  PushHttpsTransport,
  PushTransportError,
  resolvePushDeliveryTimeoutMs,
  sharedPushHttpsTransport,
} from '../security/push-https-transport.js';
import {
  type VapidCredentials,
  WebPushCryptoError,
  buildValidatedVapidPrivateKey,
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
} from '../security/web-push-crypto.js';
import { AuditService } from './audit.service.js';
import type { AuthUser, SendTestPushResponse } from '../../shared/types.js';

export const DEFAULT_BIOMETRIC_PUSH_MAX_AGE_MINUTES = 30;
export const MIN_BIOMETRIC_PUSH_MAX_AGE_MINUTES = 1;
export const MAX_BIOMETRIC_PUSH_MAX_AGE_MINUTES = 1440;

export const DEFAULT_PUSH_TTL_SECONDS = 900;
export const MIN_PUSH_TTL_SECONDS = 60;
export const MAX_PUSH_TTL_SECONDS = 86400;

export const DEFAULT_PUSH_MAX_RETRIES = 2; // Up to 3 total attempts for transient failures
export const DEFAULT_PUSH_RETRY_BASE_MS = 500;
export const MAX_PUSH_RETRY_DELAY_MS = 5000;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;
export const MAX_ACTIVE_SUBSCRIPTIONS_PER_DELIVERY = 50;
export const DEFAULT_MAX_CONCURRENT_PUSH_JOBS = 8;
export const MAX_QUEUED_BIOMETRIC_PUSH_JOBS = 250;

export interface BiometricPushDispatchInput {
  companyId: string;
  targetUserId: string;
  notificationId: string;
  notificationCreated: boolean;
  type: 'BIOMETRIC_CHECK_IN' | 'BIOMETRIC_CHECK_OUT';
  title: 'Check-in' | 'Check-out';
  body: string;
  actionUrl: string;
  attendancePunchEventId: string;
  workDate: string;
  punchTime: Date;
}

export interface BiometricWebPushPayload {
  type: 'BIOMETRIC_CHECK_IN' | 'BIOMETRIC_CHECK_OUT';
  title: 'Check-in' | 'Check-out';
  body: string;
  recordedAt: string;
  workDate: string;
  url: string;
  tag: string;
  notificationId: string;
}

export interface WebPushDeliveryOptions {
  prismaClient?: PrismaClient;
  transport?: PushHttpsTransport;
  nowMs?: number;
  maxAgeMinutes?: number;
  ttlSeconds?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  maxConsecutiveFailures?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SingleSubscriptionDeliveryResult {
  subscriptionId: string;
  endpointHash: string;
  outcome:
    | 'DELIVERED'
    | 'DEACTIVATED_STALE'
    | 'DEACTIVATED_SECURITY'
    | 'DEACTIVATED_FAILURES_LIMIT'
    | 'FAILED_TRANSIENT'
    | 'FAILED_PERMANENT';
  attempts: number;
  statusCode?: number;
  errorCode?: string;
}

export interface BiometricPushDeliverySummary {
  dispatched: boolean;
  skippedReason?: string;
  deliveredCount: number;
  failedCount: number;
  deactivatedCount: number;
  results: SingleSubscriptionDeliveryResult[];
}

export interface TestWebPushPayload {
  type: 'PUSH_TEST';
  title: 'CoreERP Test Push';
  body: string;
  recordedAt: string;
  url: string;
  tag: string;
}

export class WebPushTestDeliveryError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WebPushTestDeliveryError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function resolveBiometricPushMaxAgeMinutes(override?: number): number {
  if (
    typeof override === 'number' &&
    Number.isFinite(override) &&
    override >= MIN_BIOMETRIC_PUSH_MAX_AGE_MINUTES &&
    override <= MAX_BIOMETRIC_PUSH_MAX_AGE_MINUTES
  ) {
    return Math.trunc(override);
  }
  const raw = process.env.BIOMETRIC_PUSH_MAX_AGE_MINUTES?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_BIOMETRIC_PUSH_MAX_AGE_MINUTES &&
      parsed <= MAX_BIOMETRIC_PUSH_MAX_AGE_MINUTES
    ) {
      return parsed;
    }
  }
  return DEFAULT_BIOMETRIC_PUSH_MAX_AGE_MINUTES;
}

export function resolvePushTtlSeconds(override?: number): number {
  if (
    typeof override === 'number' &&
    Number.isFinite(override) &&
    override >= MIN_PUSH_TTL_SECONDS &&
    override <= MAX_PUSH_TTL_SECONDS
  ) {
    return Math.trunc(override);
  }
  const raw = process.env.PUSH_TTL_SECONDS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_PUSH_TTL_SECONDS &&
      parsed <= MAX_PUSH_TTL_SECONDS
    ) {
      return parsed;
    }
  }
  return DEFAULT_PUSH_TTL_SECONDS;
}

/**
 * Returns validated VAPID credentials ONLY when PUSH_NOTIFICATIONS_ENABLED === 'true'
 * and the VAPID keypair + subject are complete and mathematically consistent.
 */
export function resolveActiveVapidCredentials(): VapidCredentials | null {
  if (process.env.PUSH_NOTIFICATIONS_ENABLED !== 'true') {
    return null;
  }
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim() ?? '';
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim() ?? '';
  const subject = process.env.VAPID_SUBJECT?.trim() ?? '';
  if (!publicKey || !privateKey || !subject) {
    return null;
  }
  try {
    buildValidatedVapidPrivateKey({ publicKey, privateKey, subject });
    return { publicKey, privateKey, subject };
  } catch {
    return null;
  }
}

export function isBiometricEventFreshForPush(params: {
  punchTime: Date;
  nowMs?: number;
  maxAgeMinutes?: number;
}): boolean {
  if (!(params.punchTime instanceof Date) || Number.isNaN(params.punchTime.getTime())) {
    return false;
  }
  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMinutes = resolveBiometricPushMaxAgeMinutes(params.maxAgeMinutes);
  const ageMs = nowMs - params.punchTime.getTime();
  return ageMs <= maxAgeMinutes * 60 * 1000;
}

function sanitizeInternalNavigationUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || /[\r\n\0]/.test(trimmed)) {
    return '/attendance';
  }
  return trimmed.slice(0, 255);
}

/**
 * Builds the minimal, safe Web Push JSON payload for biometric Check-in / Check-out alerts.
 * Strictly excludes biometric templates, enrollment IDs, raw device data, and auth tokens.
 */
export function buildBiometricPushPayload(
  input: BiometricPushDispatchInput
): BiometricWebPushPayload {
  const safeBody = String(input.body || '')
    .replace(/[\r\n\t\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);

  return {
    type: input.type,
    title: input.title,
    body: safeBody,
    recordedAt: input.punchTime.toISOString(),
    workDate: String(input.workDate || '').trim().slice(0, 16),
    url: sanitizeInternalNavigationUrl(input.actionUrl),
    tag: `biometric:${String(input.attendancePunchEventId || '').trim().slice(0, 64)}`,
    notificationId: String(input.notificationId || '').trim().slice(0, 64),
  };
}

/**
 * Runtime defense-in-depth check: Web Push test mode is strictly allowed ONLY when
 * NODE_ENV is explicitly 'development' or 'test' AND PUSH_TEST_ENDPOINT_ENABLED === 'true'.
 * Production ('production') and unknown environments ALWAYS fail closed (false).
 */
export function isPushTestModeEnabled(): boolean {
  const nodeEnv = process.env.NODE_ENV;
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    return false;
  }
  return process.env.PUSH_TEST_ENDPOINT_ENABLED === 'true';
}

/**
 * Builds a minimal, clearly identifiable test Web Push JSON payload containing zero secrets,
 * zero internal URLs/endpoints, and zero business/employee data.
 */
export function buildTestPushPayload(nowMs: number = Date.now()): TestWebPushPayload {
  const date = new Date(nowMs);
  const safeIso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  const displayUtc = `${safeIso.replace('T', ' ').slice(0, 19)} UTC`;
  const tagTs = Number.isFinite(nowMs) ? Math.max(0, Math.trunc(nowMs)) : Date.now();

  return {
    type: 'PUSH_TEST',
    title: 'CoreERP Test Push',
    body: `Test notification verified at ${displayUtc}.`,
    recordedAt: safeIso,
    url: '/dashboard',
    tag: `coreerp-test-push:${tagTs}`,
  };
}

function isTransientHttpStatus(statusCode: number): boolean {
  return statusCode === 429 || statusCode === 408 || (statusCode >= 500 && statusCode <= 599);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampSmallIntStatus(statusCode?: number): number {
  if (typeof statusCode !== 'number' || !Number.isFinite(statusCode)) return 0;
  const intVal = Math.trunc(statusCode);
  if (intVal < 0 || intVal > 32767) return 0;
  return intVal;
}

interface QueuedPushTask {
  run: () => Promise<void>;
}

export interface WebPushShutdownDrainResult {
  drained: boolean;
  timedOut: boolean;
  remainingPending: number;
  remainingActive: number;
}

export class WebPushDeliveryService {
  private static pendingQueue: QueuedPushTask[] = [];
  private static activeWorkers = 0;
  private static activeJobPromises = new Set<Promise<void>>();
  private static maxConcurrentJobs = DEFAULT_MAX_CONCURRENT_PUSH_JOBS;
  private static maxQueuedJobs = MAX_QUEUED_BIOMETRIC_PUSH_JOBS;
  private static isShuttingDown = false;
  private static stopDrainingNewJobs = false;

  /**
   * Non-blocking, storm-protected post-commit hook invoked after Phase 1 biometric
   * in-app notifications are created. Never throws and never delays reconciliation.
   */
  static enqueueBiometricPushSafely(
    input: BiometricPushDispatchInput,
    options?: WebPushDeliveryOptions
  ): { queued: boolean; skippedReason?: string } {
    try {
      if (this.isShuttingDown) {
        return { queued: false, skippedReason: 'SERVER_SHUTTING_DOWN' };
      }

      // Strictly dispatch ONLY when a brand-new in-app notification row was created
      if (input.notificationCreated !== true) {
        return { queued: false, skippedReason: 'DUPLICATE_NOTIFICATION_SUPPRESSED' };
      }

      if (!isCanonicalUuid(input.companyId) || !isCanonicalUuid(input.targetUserId)) {
        return { queued: false, skippedReason: 'INVALID_IDENTIFIER' };
      }

      if (!resolveActiveVapidCredentials()) {
        return { queued: false, skippedReason: 'PUSH_DISABLED_OR_UNCONFIGURED' };
      }

      if (
        !isBiometricEventFreshForPush({
          punchTime: input.punchTime,
          nowMs: options?.nowMs,
          maxAgeMinutes: options?.maxAgeMinutes,
        })
      ) {
        return { queued: false, skippedReason: 'STALE_EVENT' };
      }

      // Guard DB-free isolated unit tests that do not stub `prisma.pushSubscription`
      const db = options?.prismaClient ?? defaultPrisma;
      if (
        db === defaultPrisma &&
        process.env.NODE_ENV === 'test' &&
        process.env.COREERP_INTEGRATION_TEST_MODE !== 'true'
      ) {
        const hasMock =
          typeof (defaultPrisma.pushSubscription?.findMany as { mock?: unknown } | undefined)
            ?.mock === 'object';
        if (!hasMock) {
          return { queued: false, skippedReason: 'UNMOCKED_UNIT_TEST_DELEGATE' };
        }
      }

      if (this.pendingQueue.length >= this.maxQueuedJobs) {
        console.warn('[WebPushDeliveryService] Dropped biometric push job due to full queue.', {
          companyId: input.companyId,
          notificationId: input.notificationId,
          queueDepth: this.pendingQueue.length,
        });
        return { queued: false, skippedReason: 'QUEUE_CAPACITY_REACHED' };
      }

      this.pendingQueue.push({
        run: async () => {
          await this.deliverBiometricPushForNotification(input, options);
        },
      });
      this.drainQueue();
      return { queued: true };
    } catch {
      return { queued: false, skippedReason: 'ENQUEUE_FAILED' };
    }
  }

  private static drainQueue(): void {
    if (this.stopDrainingNewJobs) return;
    while (this.activeWorkers < this.maxConcurrentJobs && this.pendingQueue.length > 0) {
      const nextTask = this.pendingQueue.shift();
      if (!nextTask) break;
      this.activeWorkers += 1;

      const jobPromise = Promise.resolve()
        .then(() => nextTask.run())
        .catch(() => undefined)
        .finally(() => {
          this.activeWorkers -= 1;
          this.activeJobPromises.delete(jobPromise);
          this.drainQueue();
        });

      this.activeJobPromises.add(jobPromise);
    }
  }

  /**
   * Bounded graceful shutdown drain (F-LOW-1).
   * Stops accepting new push jobs, drains pending/in-flight deliveries up to `timeoutMs`
   * (default 5000ms), never throws, and guarantees shutdown cannot block indefinitely.
   */
  static async drainForShutdown(timeoutMs: number = 5000): Promise<WebPushShutdownDrainResult> {
    this.isShuttingDown = true;

    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
        ? Math.min(Math.max(Math.trunc(timeoutMs), 0), 30_000)
        : 5000;

    try {
      this.drainQueue();

      if (this.pendingQueue.length === 0 && this.activeJobPromises.size === 0) {
        return {
          drained: true,
          timedOut: false,
          remainingPending: 0,
          remainingActive: 0,
        };
      }

      if (effectiveTimeoutMs === 0) {
        return {
          drained: false,
          timedOut: true,
          remainingPending: this.pendingQueue.length,
          remainingActive: this.activeJobPromises.size,
        };
      }

      let aborted = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const drainAll = async (): Promise<void> => {
        while (!aborted && (this.pendingQueue.length > 0 || this.activeJobPromises.size > 0)) {
          this.drainQueue();
          if (this.activeJobPromises.size > 0) {
            await Promise.allSettled(Array.from(this.activeJobPromises));
          } else {
            break;
          }
        }
      };

      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          aborted = true;
          resolve();
        }, effectiveTimeoutMs);
        timer.unref?.();
      });

      try {
        await Promise.race([drainAll(), timeoutPromise]);
      } finally {
        aborted = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }

      const remainingPending = this.pendingQueue.length;
      const remainingActive = this.activeJobPromises.size;
      const drained = remainingPending === 0 && remainingActive === 0;
      if (!drained && timedOut) {
        this.stopDrainingNewJobs = true;
      }

      return {
        drained,
        timedOut: !drained && timedOut,
        remainingPending,
        remainingActive,
      };
    } catch {
      return {
        drained: false,
        timedOut: false,
        remainingPending: this.pendingQueue.length,
        remainingActive: this.activeJobPromises.size,
      };
    }
  }

  /**
   * Awaits completion of all currently queued and in-flight background push jobs (for tests).
   */
  static async flushPendingJobsForTesting(): Promise<void> {
    while (this.pendingQueue.length > 0 || this.activeJobPromises.size > 0) {
      this.drainQueue();
      if (this.activeJobPromises.size > 0) {
        await Promise.all(Array.from(this.activeJobPromises));
      }
    }
  }

  static configureQueueLimitsForTesting(params: {
    maxConcurrentJobs?: number;
    maxQueuedJobs?: number;
  }): void {
    if (typeof params.maxConcurrentJobs === 'number' && params.maxConcurrentJobs >= 1) {
      this.maxConcurrentJobs = Math.trunc(params.maxConcurrentJobs);
    }
    if (typeof params.maxQueuedJobs === 'number' && params.maxQueuedJobs >= 1) {
      this.maxQueuedJobs = Math.trunc(params.maxQueuedJobs);
    }
  }

  static resetDeliveryQueueForTesting(): void {
    this.pendingQueue = [];
    this.activeWorkers = 0;
    this.activeJobPromises.clear();
    this.maxConcurrentJobs = DEFAULT_MAX_CONCURRENT_PUSH_JOBS;
    this.maxQueuedJobs = MAX_QUEUED_BIOMETRIC_PUSH_JOBS;
    this.isShuttingDown = false;
    this.stopDrainingNewJobs = false;
  }

  /**
   * Synchronously-awaitable delivery worker for one newly created biometric in-app notification.
   * Fetches all active subscriptions for `(companyId, targetUserId)` and delivers to each
   * active device using decrypted material only immediately before transmission.
   */
  static async deliverBiometricPushForNotification(
    input: BiometricPushDispatchInput,
    options?: WebPushDeliveryOptions
  ): Promise<BiometricPushDeliverySummary> {
    if (input.notificationCreated !== true) {
      return {
        dispatched: false,
        skippedReason: 'DUPLICATE_NOTIFICATION_SUPPRESSED',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    if (!isCanonicalUuid(input.companyId) || !isCanonicalUuid(input.targetUserId)) {
      return {
        dispatched: false,
        skippedReason: 'INVALID_IDENTIFIER',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    const vapidCredentials = resolveActiveVapidCredentials();
    if (!vapidCredentials) {
      return {
        dispatched: false,
        skippedReason: 'PUSH_DISABLED_OR_UNCONFIGURED',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    if (
      !isBiometricEventFreshForPush({
        punchTime: input.punchTime,
        nowMs: options?.nowMs,
        maxAgeMinutes: options?.maxAgeMinutes,
      })
    ) {
      return {
        dispatched: false,
        skippedReason: 'STALE_EVENT',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    const db = options?.prismaClient ?? defaultPrisma;
    if (typeof db?.pushSubscription?.findMany !== 'function') {
      return {
        dispatched: false,
        skippedReason: 'PUSH_STORAGE_UNAVAILABLE',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    let subscriptions: Array<{
      id: string;
      companyId: string;
      userId: string;
      endpointHash: string;
      endpoint: string;
      p256dhEncrypted: string;
      authEncrypted: string;
      consecutiveFailures: number;
    }>;

    try {
      subscriptions = await db.pushSubscription.findMany({
        where: {
          companyId: input.companyId,
          userId: input.targetUserId,
          isActive: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: MAX_ACTIVE_SUBSCRIPTIONS_PER_DELIVERY,
        select: {
          id: true,
          companyId: true,
          userId: true,
          endpointHash: true,
          endpoint: true,
          p256dhEncrypted: true,
          authEncrypted: true,
          consecutiveFailures: true,
        },
      });
    } catch {
      return {
        dispatched: false,
        skippedReason: 'SUBSCRIPTION_LOOKUP_FAILED',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    if (!subscriptions || subscriptions.length === 0) {
      return {
        dispatched: false,
        skippedReason: 'NO_ACTIVE_SUBSCRIPTIONS',
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        results: [],
      };
    }

    const payload = buildBiometricPushPayload(input);
    const payloadJson = JSON.stringify(payload);
    const transport = options?.transport ?? sharedPushHttpsTransport;
    const ttlSeconds = resolvePushTtlSeconds(options?.ttlSeconds);
    const timeoutMs = resolvePushDeliveryTimeoutMs(options?.timeoutMs);
    const maxRetries = Math.max(0, Math.min(5, Math.trunc(options?.maxRetries ?? DEFAULT_PUSH_MAX_RETRIES)));
    const retryBaseMs = Math.max(0, Math.trunc(options?.retryBaseMs ?? DEFAULT_PUSH_RETRY_BASE_MS));
    const maxConsecutiveFailures = Math.max(
      1,
      Math.trunc(options?.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES)
    );
    const sleepFn = options?.sleepFn ?? defaultSleep;

    // Fan out across active devices; transport's internal semaphore enforces bounded concurrency
    const results = await Promise.all(
      subscriptions.map((sub) =>
        this.deliverToSingleSubscription({
          subscription: sub,
          expectedCompanyId: input.companyId,
          expectedUserId: input.targetUserId,
          payloadJson,
          vapidCredentials,
          transport,
          ttlSeconds,
          timeoutMs,
          maxRetries,
          retryBaseMs,
          maxConsecutiveFailures,
          sleepFn,
          db,
          nowMs: options?.nowMs,
        })
      )
    );

    let deliveredCount = 0;
    let failedCount = 0;
    let deactivatedCount = 0;
    for (const r of results) {
      if (r.outcome === 'DELIVERED') {
        deliveredCount += 1;
      } else {
        failedCount += 1;
        if (
          r.outcome === 'DEACTIVATED_STALE' ||
          r.outcome === 'DEACTIVATED_SECURITY' ||
          r.outcome === 'DEACTIVATED_FAILURES_LIMIT'
        ) {
          deactivatedCount += 1;
        }
      }
    }

    return {
      dispatched: true,
      deliveredCount,
      failedCount,
      deactivatedCount,
      results,
    };
  }

  /**
   * Sends a temporary verification Web Push notification strictly to the authenticated
   * ADMIN / SUPER_ADMIN actor's own active device subscriptions in their own company.
   * Reuses the Phase 2C encrypted delivery engine without writing any Notification or
   * business records. Never permitted when NODE_ENV=production or when flag is disabled.
   */
  static async deliverTestPushForUser(
    actor: AuthUser,
    options?: WebPushDeliveryOptions
  ): Promise<SendTestPushResponse> {
    if (!isPushTestModeEnabled()) {
      const isProdOrDisallowedEnv =
        process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test';
      throw new WebPushTestDeliveryError(
        403,
        'PUSH_TEST_DISABLED',
        isProdOrDisallowedEnv
          ? 'Test Web Push notifications are strictly forbidden in this environment.'
          : 'Test Web Push notifications are disabled on this server.'
      );
    }

    if (!actor) {
      throw new WebPushTestDeliveryError(401, 'UNAUTHENTICATED', 'Authentication required.');
    }
    if (actor.isPreview) {
      throw new WebPushTestDeliveryError(
        403,
        'PREVIEW_MODE_READ_ONLY',
        'Preview sessions cannot send live test push notifications.'
      );
    }

    const userId = (actor.userId || actor.id || '').trim();
    const companyId = (actor.companyId || '').trim();
    if (!userId || !companyId) {
      throw new WebPushTestDeliveryError(
        401,
        'UNAUTHENTICATED',
        'Valid authenticated user and company context required.'
      );
    }

    if (actor.role !== 'ADMIN' && actor.role !== 'SUPER_ADMIN') {
      throw new WebPushTestDeliveryError(
        403,
        'FORBIDDEN',
        'Only company administrators (ADMIN or SUPER_ADMIN) can send test push notifications.'
      );
    }

    const vapidCredentials = resolveActiveVapidCredentials();
    if (!vapidCredentials) {
      throw new WebPushTestDeliveryError(
        503,
        'PUSH_NOTIFICATIONS_DISABLED',
        'Web Push notifications are not enabled or configured on this server.'
      );
    }

    const db = options?.prismaClient ?? defaultPrisma;
    if (typeof db?.user?.findUnique !== 'function' || typeof db?.pushSubscription?.findMany !== 'function') {
      throw new WebPushTestDeliveryError(
        503,
        'PUSH_STORAGE_UNAVAILABLE',
        'Push notification storage is temporarily unavailable.'
      );
    }

    const liveUser = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, companyId: true, role: true, isActive: true },
    });

    if (!liveUser || !liveUser.isActive || liveUser.companyId !== companyId) {
      throw new WebPushTestDeliveryError(
        401,
        'ACCOUNT_INACTIVE_OR_REVOKED',
        'Account is inactive or session has been revoked.'
      );
    }

    if (liveUser.role !== 'ADMIN' && liveUser.role !== 'SUPER_ADMIN') {
      throw new WebPushTestDeliveryError(
        403,
        'FORBIDDEN',
        'Only active company administrators (ADMIN or SUPER_ADMIN) can send test push notifications.'
      );
    }

    const subscriptions = await db.pushSubscription.findMany({
      where: {
        companyId,
        userId,
        isActive: true,
      },
      orderBy: { updatedAt: 'desc' },
      take: MAX_ACTIVE_SUBSCRIPTIONS_PER_DELIVERY,
      select: {
        id: true,
        companyId: true,
        userId: true,
        endpointHash: true,
        endpoint: true,
        p256dhEncrypted: true,
        authEncrypted: true,
        consecutiveFailures: true,
      },
    });

    if (!subscriptions || subscriptions.length === 0) {
      return {
        dispatched: false,
        attemptedCount: 0,
        deliveredCount: 0,
        failedCount: 0,
        deactivatedCount: 0,
        message:
          'No active push subscriptions found for your account. Enable Push Notifications on a device first.',
      };
    }

    const payload = buildTestPushPayload(options?.nowMs);
    const payloadJson = JSON.stringify(payload);
    const transport = options?.transport ?? sharedPushHttpsTransport;
    const ttlSeconds = resolvePushTtlSeconds(options?.ttlSeconds);
    const timeoutMs = resolvePushDeliveryTimeoutMs(options?.timeoutMs);
    const maxRetries = Math.max(0, Math.min(5, Math.trunc(options?.maxRetries ?? DEFAULT_PUSH_MAX_RETRIES)));
    const retryBaseMs = Math.max(0, Math.trunc(options?.retryBaseMs ?? DEFAULT_PUSH_RETRY_BASE_MS));
    const maxConsecutiveFailures = Math.max(
      1,
      Math.trunc(options?.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES)
    );
    const sleepFn = options?.sleepFn ?? defaultSleep;

    const results = await Promise.all(
      subscriptions.map((sub) =>
        this.deliverToSingleSubscription({
          subscription: sub,
          expectedCompanyId: companyId,
          expectedUserId: userId,
          payloadJson,
          vapidCredentials,
          transport,
          ttlSeconds,
          timeoutMs,
          maxRetries,
          retryBaseMs,
          maxConsecutiveFailures,
          sleepFn,
          db,
          nowMs: options?.nowMs,
        })
      )
    );

    const attemptedCount = subscriptions.length;
    let deliveredCount = 0;
    let failedCount = 0;
    let deactivatedCount = 0;

    for (const r of results) {
      if (r.outcome === 'DELIVERED') {
        deliveredCount += 1;
      } else {
        failedCount += 1;
        if (
          r.outcome === 'DEACTIVATED_STALE' ||
          r.outcome === 'DEACTIVATED_SECURITY' ||
          r.outcome === 'DEACTIVATED_FAILURES_LIMIT'
        ) {
          deactivatedCount += 1;
        }
      }
    }

    if (typeof db.auditLog?.create === 'function') {
      await AuditService.log(
        {
          companyId,
          userId,
          action: 'PUSH_TEST_NOTIFICATION_SENT',
          entity: 'PushSubscription',
          severity: deliveredCount > 0 ? 'INFO' : 'WARN',
          metadata: {
            attemptedCount,
            deliveredCount,
            failedCount,
            deactivatedCount,
          },
        },
        db
      ).catch(() => null);
    }

    const deviceNoun = (count: number) => (count === 1 ? 'device' : 'devices');

    if (deliveredCount > 0 && failedCount === 0) {
      return {
        dispatched: true,
        attemptedCount,
        deliveredCount,
        failedCount,
        deactivatedCount,
        message: `Sent test push to ${deliveredCount} active ${deviceNoun(deliveredCount)}.`,
      };
    }

    if (deliveredCount > 0) {
      return {
        dispatched: true,
        attemptedCount,
        deliveredCount,
        failedCount,
        deactivatedCount,
        message: `Sent test push to ${deliveredCount} of ${attemptedCount} ${deviceNoun(attemptedCount)} (${failedCount} failed${
          deactivatedCount > 0 ? `, ${deactivatedCount} deactivated` : ''
        }).`,
      };
    }

    return {
      dispatched: false,
      attemptedCount,
      deliveredCount: 0,
      failedCount,
      deactivatedCount,
      message: `Test push delivery failed for ${attemptedCount} subscribed ${deviceNoun(attemptedCount)}${
        deactivatedCount > 0 ? ` (${deactivatedCount} stale or invalid deactivated)` : ''
      }.`,
    };
  }

  private static async deliverToSingleSubscription(params: {
    subscription: {
      id: string;
      companyId: string;
      userId: string;
      endpointHash: string;
      endpoint: string;
      p256dhEncrypted: string;
      authEncrypted: string;
      consecutiveFailures: number;
    };
    expectedCompanyId: string;
    expectedUserId: string;
    payloadJson: string;
    vapidCredentials: VapidCredentials;
    transport: PushHttpsTransport;
    ttlSeconds: number;
    timeoutMs: number;
    maxRetries: number;
    retryBaseMs: number;
    maxConsecutiveFailures: number;
    sleepFn: (ms: number) => Promise<void>;
    db: PrismaClient;
    nowMs?: number;
  }): Promise<SingleSubscriptionDeliveryResult> {
    const { subscription: sub, db } = params;

    // Defense in depth: verify row belongs strictly to the target company and user
    if (sub.companyId !== params.expectedCompanyId || sub.userId !== params.expectedUserId) {
      return {
        subscriptionId: sub.id,
        endpointHash: sub.endpointHash,
        outcome: 'FAILED_PERMANENT',
        attempts: 0,
        errorCode: 'TENANT_SCOPE_MISMATCH',
      };
    }

    // Decrypt endpoint, p256dh, and auth ONLY immediately before delivery
    let decrypted: DecryptedPushSubscriptionMaterial;
    try {
      decrypted = PushSubscriptionCryptoService.decryptSubscriptionMaterial({
        endpoint: sub.endpoint,
        p256dhEncrypted: sub.p256dhEncrypted,
        authEncrypted: sub.authEncrypted,
      });
    } catch {
      await this.deactivateSubscriptionSafely({
        db,
        subscriptionId: sub.id,
        companyId: sub.companyId,
        userId: sub.userId,
        endpointHash: sub.endpointHash,
        statusCode: 0,
        reason: 'PUSH_DECRYPT_FAILED',
        auditAction: 'PUSH_SUBSCRIPTION_DEACTIVATED',
        severity: 'WARN',
      });
      return {
        subscriptionId: sub.id,
        endpointHash: sub.endpointHash,
        outcome: 'DEACTIVATED_SECURITY',
        attempts: 0,
        errorCode: 'PUSH_DECRYPT_FAILED',
      };
    }

    // Encrypt Web Push payload (RFC 8291 aes128gcm) and sign VAPID JWT (RFC 8292 ES256)
    let encryptedBody: Buffer;
    let vapidAuthHeader: string;
    try {
      const enc = encryptWebPushPayload(params.payloadJson, {
        p256dh: decrypted.p256dh,
        auth: decrypted.auth,
      });
      encryptedBody = enc.ciphertext;

      const vapid = buildVapidAuthorizationHeader({
        audienceOrigin: decrypted.endpoint,
        credentials: params.vapidCredentials,
        nowMs: params.nowMs,
      });
      vapidAuthHeader = vapid.authorization;
    } catch (err) {
      const code = err instanceof WebPushCryptoError ? err.code : 'PUSH_CRYPTO_PREPARE_FAILED';
      const isInvalidSubscriberKey = code === 'INVALID_SUBSCRIBER_KEYS';
      if (isInvalidSubscriberKey) {
        await this.deactivateSubscriptionSafely({
          db,
          subscriptionId: sub.id,
          companyId: sub.companyId,
          userId: sub.userId,
          endpointHash: sub.endpointHash,
          statusCode: 0,
          reason: 'INVALID_SUBSCRIBER_KEYS',
          auditAction: 'PUSH_SUBSCRIPTION_DEACTIVATED',
          severity: 'WARN',
        });
        return {
          subscriptionId: sub.id,
          endpointHash: sub.endpointHash,
          outcome: 'DEACTIVATED_SECURITY',
          attempts: 0,
          errorCode: code,
        };
      }
      await this.recordFailureSafely({
        db,
        subscriptionId: sub.id,
        companyId: sub.companyId,
        userId: sub.userId,
        endpointHash: sub.endpointHash,
        priorFailures: sub.consecutiveFailures,
        maxConsecutiveFailures: params.maxConsecutiveFailures,
        statusCode: 0,
      });
      return {
        subscriptionId: sub.id,
        endpointHash: sub.endpointHash,
        outcome: 'FAILED_PERMANENT',
        attempts: 0,
        errorCode: code,
      };
    }

    const requestHeaders: Record<string, string> = {
      Authorization: vapidAuthHeader,
      TTL: String(params.ttlSeconds),
      Urgency: 'high',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
    };

    const totalMaxAttempts = 1 + params.maxRetries;
    let attempt = 0;
    let lastStatusCode: number | undefined;
    let lastErrorCode = 'PUSH_DELIVERY_FAILED';

    while (attempt < totalMaxAttempts) {
      attempt += 1;
      try {
        const res = await params.transport.post({
          endpoint: decrypted.endpoint,
          headers: requestHeaders,
          body: encryptedBody,
          timeoutMs: params.timeoutMs,
        });

        lastStatusCode = res.statusCode;

        // RFC 8030 success codes (201 Created is standard; accept any 2xx)
        if (res.statusCode >= 200 && res.statusCode < 300) {
          await this.recordSuccessSafely({
            db,
            subscriptionId: sub.id,
            companyId: sub.companyId,
            userId: sub.userId,
          });
          return {
            subscriptionId: sub.id,
            endpointHash: sub.endpointHash,
            outcome: 'DELIVERED',
            attempts: attempt,
            statusCode: res.statusCode,
          };
        }

        // HTTP 404 / 410: Subscription expired / unregistered -> deactivate immediately, zero retry
        if (res.statusCode === 404 || res.statusCode === 410) {
          const reason =
            res.statusCode === 410 ? 'PUSH_ENDPOINT_GONE_410' : 'PUSH_ENDPOINT_NOT_FOUND_404';
          await this.deactivateSubscriptionSafely({
            db,
            subscriptionId: sub.id,
            companyId: sub.companyId,
            userId: sub.userId,
            endpointHash: sub.endpointHash,
            statusCode: res.statusCode,
            reason,
            auditAction: 'PUSH_SUBSCRIPTION_DEACTIVATED',
            severity: 'INFO',
          });
          return {
            subscriptionId: sub.id,
            endpointHash: sub.endpointHash,
            outcome: 'DEACTIVATED_STALE',
            attempts: attempt,
            statusCode: res.statusCode,
            errorCode: reason,
          };
        }

        // Transient HTTP error (429 / 408 / 5xx): bounded retry with exponential backoff
        if (isTransientHttpStatus(res.statusCode)) {
          lastErrorCode = `PUSH_HTTP_${res.statusCode}`;
          if (attempt < totalMaxAttempts) {
            const expDelay = Math.min(
              params.retryBaseMs * Math.pow(2, attempt - 1),
              MAX_PUSH_RETRY_DELAY_MS
            );
            const retryAfterMs =
              res.retryAfterSeconds !== null
                ? Math.min(res.retryAfterSeconds * 1000, MAX_PUSH_RETRY_DELAY_MS)
                : 0;
            const delayMs = Math.max(expDelay, retryAfterMs);
            if (delayMs > 0) {
              await params.sleepFn(delayMs);
            }
            continue;
          }
          const exceededLimit = await this.recordFailureSafely({
            db,
            subscriptionId: sub.id,
            companyId: sub.companyId,
            userId: sub.userId,
            endpointHash: sub.endpointHash,
            priorFailures: sub.consecutiveFailures,
            maxConsecutiveFailures: params.maxConsecutiveFailures,
            statusCode: res.statusCode,
          });
          return {
            subscriptionId: sub.id,
            endpointHash: sub.endpointHash,
            outcome: exceededLimit ? 'DEACTIVATED_FAILURES_LIMIT' : 'FAILED_TRANSIENT',
            attempts: attempt,
            statusCode: res.statusCode,
            errorCode: lastErrorCode,
          };
        }

        // Permanent 4xx client/auth/payload failure (400, 401, 403, 413, etc.): no infinite retries
        lastErrorCode = `PUSH_HTTP_${res.statusCode}`;
        const exceededLimit = await this.recordFailureSafely({
          db,
          subscriptionId: sub.id,
          companyId: sub.companyId,
          userId: sub.userId,
          endpointHash: sub.endpointHash,
          priorFailures: sub.consecutiveFailures,
          maxConsecutiveFailures: params.maxConsecutiveFailures,
          statusCode: res.statusCode,
        });
        return {
          subscriptionId: sub.id,
          endpointHash: sub.endpointHash,
          outcome: exceededLimit ? 'DEACTIVATED_FAILURES_LIMIT' : 'FAILED_PERMANENT',
          attempts: attempt,
          statusCode: res.statusCode,
          errorCode: lastErrorCode,
        };
      } catch (err) {
        const transportErr =
          err instanceof PushTransportError
            ? err
            : new PushTransportError({
                code: 'PUSH_TRANSPORT_UNKNOWN_ERROR',
                message: 'Unexpected error during push delivery.',
                retryable: true,
              });

        lastErrorCode = transportErr.code;
        lastStatusCode = transportErr.statusCode;

        // Security violation (private IP rebinding, 3xx redirect, TLS verification failure):
        // quarantine immediately, zero retries
        if (transportErr.securityViolation) {
          const reason = transportErr.code.slice(0, 64);
          await this.deactivateSubscriptionSafely({
            db,
            subscriptionId: sub.id,
            companyId: sub.companyId,
            userId: sub.userId,
            endpointHash: sub.endpointHash,
            statusCode: transportErr.statusCode ?? 0,
            reason,
            auditAction: 'PUSH_SUBSCRIPTION_SECURITY_REVOKED',
            severity: 'WARN',
          });
          return {
            subscriptionId: sub.id,
            endpointHash: sub.endpointHash,
            outcome: 'DEACTIVATED_SECURITY',
            attempts: attempt,
            statusCode: transportErr.statusCode,
            errorCode: transportErr.code,
          };
        }

        // Retryable transport failure (timeout, transient network / DNS error)
        if (transportErr.retryable && attempt < totalMaxAttempts) {
          const delayMs = Math.min(
            params.retryBaseMs * Math.pow(2, attempt - 1),
            MAX_PUSH_RETRY_DELAY_MS
          );
          if (delayMs > 0) {
            await params.sleepFn(delayMs);
          }
          continue;
        }

        const exceededLimit = await this.recordFailureSafely({
          db,
          subscriptionId: sub.id,
          companyId: sub.companyId,
          userId: sub.userId,
          endpointHash: sub.endpointHash,
          priorFailures: sub.consecutiveFailures,
          maxConsecutiveFailures: params.maxConsecutiveFailures,
          statusCode: transportErr.statusCode ?? 0,
        });
        return {
          subscriptionId: sub.id,
          endpointHash: sub.endpointHash,
          outcome: exceededLimit
            ? 'DEACTIVATED_FAILURES_LIMIT'
            : transportErr.retryable
              ? 'FAILED_TRANSIENT'
              : 'FAILED_PERMANENT',
          attempts: attempt,
          statusCode: transportErr.statusCode,
          errorCode: transportErr.code,
        };
      }
    }

    return {
      subscriptionId: sub.id,
      endpointHash: sub.endpointHash,
      outcome: 'FAILED_TRANSIENT',
      attempts: attempt,
      statusCode: lastStatusCode,
      errorCode: lastErrorCode,
    };
  }

  private static async recordSuccessSafely(params: {
    db: PrismaClient;
    subscriptionId: string;
    companyId: string;
    userId: string;
  }): Promise<void> {
    try {
      if (typeof params.db?.pushSubscription?.updateMany !== 'function') return;
      await params.db.pushSubscription.updateMany({
        where: {
          id: params.subscriptionId,
          companyId: params.companyId,
          userId: params.userId,
          isActive: true,
        },
        data: {
          consecutiveFailures: 0,
          lastSuccessAt: new Date(),
          lastFailureAt: null,
          lastFailureStatus: null,
        },
      });
    } catch {
      // Never propagate DB telemetry update failures
    }
  }

  private static async recordFailureSafely(params: {
    db: PrismaClient;
    subscriptionId: string;
    companyId: string;
    userId: string;
    endpointHash: string;
    priorFailures: number;
    maxConsecutiveFailures: number;
    statusCode: number;
  }): Promise<boolean> {
    const nextFailures = Math.max(0, Math.trunc(params.priorFailures || 0)) + 1;
    const shouldDeactivate = nextFailures >= params.maxConsecutiveFailures;

    try {
      if (typeof params.db?.pushSubscription?.updateMany === 'function') {
        const now = new Date();
        await params.db.pushSubscription.updateMany({
          where: {
            id: params.subscriptionId,
            companyId: params.companyId,
            userId: params.userId,
            isActive: true,
          },
          data: shouldDeactivate
            ? {
                isActive: false,
                revokedAt: now,
                revokedReason: 'PUSH_CONSECUTIVE_FAILURES_LIMIT',
                consecutiveFailures: nextFailures,
                lastFailureAt: now,
                lastFailureStatus: clampSmallIntStatus(params.statusCode),
              }
            : {
                consecutiveFailures: nextFailures,
                lastFailureAt: now,
                lastFailureStatus: clampSmallIntStatus(params.statusCode),
              },
        });
      }

      if (shouldDeactivate && typeof params.db?.auditLog?.create === 'function') {
        await AuditService.log(
          {
            companyId: params.companyId,
            userId: params.userId,
            action: 'PUSH_SUBSCRIPTION_DEACTIVATED',
            entity: 'PushSubscription',
            entityId: params.subscriptionId,
            severity: 'WARN',
            metadata: {
              endpointHash: params.endpointHash,
              consecutiveFailures: nextFailures,
              statusCode: clampSmallIntStatus(params.statusCode),
              reason: 'PUSH_CONSECUTIVE_FAILURES_LIMIT',
            },
          },
          params.db
        ).catch(() => null);
      }
    } catch {
      // Never propagate DB telemetry update failures
    }

    return shouldDeactivate;
  }

  private static async deactivateSubscriptionSafely(params: {
    db: PrismaClient;
    subscriptionId: string;
    companyId: string;
    userId: string;
    endpointHash: string;
    statusCode: number;
    reason: string;
    auditAction: string;
    severity: 'INFO' | 'WARN';
  }): Promise<void> {
    try {
      const now = new Date();
      if (typeof params.db?.pushSubscription?.updateMany === 'function') {
        await params.db.pushSubscription.updateMany({
          where: {
            id: params.subscriptionId,
            companyId: params.companyId,
            userId: params.userId,
            isActive: true,
          },
          data: {
            isActive: false,
            revokedAt: now,
            revokedReason: params.reason.slice(0, 64),
            consecutiveFailures: { increment: 1 },
            lastFailureAt: now,
            lastFailureStatus: clampSmallIntStatus(params.statusCode),
          },
        });
      }

      if (typeof params.db?.auditLog?.create === 'function') {
        await AuditService.log(
          {
            companyId: params.companyId,
            userId: params.userId,
            action: params.auditAction,
            entity: 'PushSubscription',
            entityId: params.subscriptionId,
            severity: params.severity,
            metadata: {
              endpointHash: params.endpointHash,
              statusCode: clampSmallIntStatus(params.statusCode),
              reason: params.reason.slice(0, 64),
            },
          },
          params.db
        ).catch(() => null);
      }
    } catch {
      // Never propagate deactivation failures
    }
  }
}
