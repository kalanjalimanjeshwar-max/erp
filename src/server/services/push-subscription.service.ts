/**
 * CoreERP Phase 2B — Web Push Subscription Lifecycle Service
 *
 * Manages tenant-scoped, encrypted Web Push subscriptions using Phase 2A's
 * PushSubscription model and dedicated PushSubscriptionCryptoService:
 * - Exposes only safe client configuration (enabled flag, VAPID public key, per-user cap).
 * - Validates HTTPS endpoints (SSRF/private-IP/redirect hardened) and RFC 8291 key material.
 * - Encrypts endpoint, p256dh, and auth at rest via dedicated PUSH_ENCRYPTION_KEY ring.
 * - Uses PostgreSQL row locking (User FOR UPDATE) + atomic upsert inside a retriable
 *   transaction for race-safe ownership transfer and per-user active subscription limits.
 * - Scopes all deletions strictly to (companyId, userId) and avoids leaking whether
 *   another user's endpoint exists.
 * - Provides fail-safe lifecycle helpers for logout, account switch, and user deactivation.
 */

import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import {
  isCanonicalUuid,
  isPgUniqueViolation,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';
import {
  PushSubscriptionCryptoError,
  PushSubscriptionCryptoService,
  hashPushEndpoint,
} from '../security/push-subscription-crypto.service.js';
import {
  type PushDnsLookupFn,
  isValidEndpointHash,
  validateOptionalDeviceLabel,
  validateOptionalPlatform,
  validatePushEndpointDns,
  validatePushEndpointUrl,
  validatePushKeyMaterial,
} from '../security/push-endpoint-validator.js';
import { buildValidatedVapidPrivateKey } from '../security/web-push-crypto.js';
import { isPushTestModeEnabled } from './web-push-delivery.service.js';
import { AuditService } from './audit.service.js';
import type {
  AuthUser,
  DeleteAllPushSubscriptionsResponse,
  DeletePushSubscriptionResponse,
  PushClientConfigResponse,
  PushSubscriptionSummaryResponse,
  RegisterPushSubscriptionRequest,
} from '../../shared/types.js';

export const DEFAULT_MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER = 10;
export const MIN_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER = 1;
export const MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER = 50;

export class PushSubscriptionServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'PushSubscriptionServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface PushServiceExecutionContext {
  correlationId?: string;
  ipAddress?: string;
  userAgent?: string;
  maxActiveSubscriptionsPerUser?: number;
  prismaClient?: PrismaClient;
  dnsLookupFn?: PushDnsLookupFn;
  dnsTimeoutMs?: number;
}

function truncateString(value: string | undefined, maxLength: number): string | undefined {
  if (!value) return undefined;
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/**
 * Resolves the configurable per-user active subscription ceiling (default: 10).
 */
export function resolveMaxActiveSubscriptionsPerUser(override?: number): number {
  if (
    typeof override === 'number' &&
    Number.isInteger(override) &&
    override >= MIN_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER &&
    override <= MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER
  ) {
    return override;
  }

  const rawEnv = process.env.PUSH_MAX_SUBSCRIPTIONS_PER_USER?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER &&
      parsed <= MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER
    ) {
      return parsed;
    }
  }

  return DEFAULT_MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER;
}

function resolveActorIds(actor: AuthUser): { userId: string; companyId: string } {
  if (!actor || actor.isPreview) {
    throw new PushSubscriptionServiceError(
      403,
      'PREVIEW_MODE_READ_ONLY',
      'Preview sessions cannot access or modify live push notification subscriptions.'
    );
  }
  const userId = (actor.userId || actor.id || '').trim();
  const companyId = (actor.companyId || '').trim();
  if (!userId || !companyId) {
    throw new PushSubscriptionServiceError(
      401,
      'UNAUTHENTICATED',
      'Valid authenticated user and company context required.'
    );
  }
  return { userId, companyId };
}

/**
 * Normalizes an optional client-supplied endpoint hash or HTTPS endpoint URL into
 * a validated lowercase 64-char SHA-256 hex digest without ever logging the raw endpoint.
 * Returns null if invalid or absent (used by non-blocking auth lifecycle paths).
 */
export function extractOptionalEndpointHashSafely(input: {
  endpointHash?: unknown;
  endpoint?: unknown;
  pushEndpointHash?: unknown;
  pushEndpoint?: unknown;
}): string | null {
  const rawHash = input.endpointHash ?? input.pushEndpointHash;
  if (typeof rawHash === 'string') {
    const trimmed = rawHash.trim().toLowerCase();
    if (isValidEndpointHash(trimmed)) {
      return trimmed;
    }
  }

  const rawEndpoint = input.endpoint ?? input.pushEndpoint;
  if (typeof rawEndpoint === 'string' && rawEndpoint.trim().length > 0) {
    const validated = validatePushEndpointUrl(rawEndpoint);
    if (validated.valid) {
      try {
        return hashPushEndpoint(validated.normalizedEndpoint);
      } catch {
        return null;
      }
    }
  }

  return null;
}

export class PushSubscriptionService {
  /**
   * Returns strictly safe client-side Web Push configuration.
   * Never exposes VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_ENCRYPTION_KEY, or subscription data.
   */
  static getClientConfig(options?: {
    maxActiveSubscriptionsPerUser?: number;
    actorRole?: string;
  }): PushClientConfigResponse {
    const flagEnabled = process.env.PUSH_NOTIFICATIONS_ENABLED === 'true';
    const rawPublicKey = process.env.VAPID_PUBLIC_KEY?.trim() ?? '';
    const rawPrivateKey = process.env.VAPID_PRIVATE_KEY?.trim() ?? '';
    const rawSubject = process.env.VAPID_SUBJECT?.trim() ?? '';

    const maxSubscriptionsPerUser = resolveMaxActiveSubscriptionsPerUser(
      options?.maxActiveSubscriptionsPerUser
    );
    const isAdminActor = options?.actorRole === 'ADMIN' || options?.actorRole === 'SUPER_ADMIN';

    if (!flagEnabled || !rawPublicKey || !rawPrivateKey || !rawSubject) {
      return {
        enabled: false,
        vapidPublicKey: null,
        maxSubscriptionsPerUser,
      };
    }

    // F-MED-1: Fail closed if VAPID public/private keys do not form a valid matching P-256 pair
    // or subject is invalid, so clients never register subscriptions that delivery cannot sign.
    try {
      const validated = buildValidatedVapidPrivateKey({
        publicKey: rawPublicKey,
        privateKey: rawPrivateKey,
        subject: rawSubject,
      });

      const testPushEnabled = Boolean(isPushTestModeEnabled() && isAdminActor);
      return {
        enabled: true,
        vapidPublicKey: validated.publicKeyBase64Url,
        maxSubscriptionsPerUser,
        ...(testPushEnabled ? { testPushEnabled: true } : {}),
      };
    } catch {
      return {
        enabled: false,
        vapidPublicKey: null,
        maxSubscriptionsPerUser,
      };
    }
  }

  /**
   * Registers or atomically refreshes / transfers ownership of a browser PushSubscription
   * for the authenticated active user in their authoritative company.
   */
  static async registerSubscription(
    actor: AuthUser,
    input: RegisterPushSubscriptionRequest,
    context?: PushServiceExecutionContext
  ): Promise<PushSubscriptionSummaryResponse> {
    const { userId, companyId } = resolveActorIds(actor);

    const clientConfig = this.getClientConfig({
      maxActiveSubscriptionsPerUser: context?.maxActiveSubscriptionsPerUser,
    });
    if (!clientConfig.enabled) {
      throw new PushSubscriptionServiceError(
        503,
        'PUSH_NOTIFICATIONS_DISABLED',
        'Web Push notifications are currently disabled on this server.'
      );
    }

    // Validate endpoint URL syntax & authority canonicalization (HTTPS, private IP literals, redirect/traversal)
    const endpointCheck = validatePushEndpointUrl(input?.endpoint);
    if ('code' in endpointCheck) {
      throw new PushSubscriptionServiceError(400, endpointCheck.code, endpointCheck.message);
    }

    // Validate RFC 8291 key material (p256dh 65B uncompressed P-256 + auth 16B) before performing DNS lookup
    const keysObj =
      input && typeof input.keys === 'object' && input.keys !== null
        ? input.keys
        : ({} as { p256dh?: unknown; auth?: unknown });
    const keysCheck = validatePushKeyMaterial(keysObj.p256dh, keysObj.auth);
    if ('code' in keysCheck) {
      throw new PushSubscriptionServiceError(400, keysCheck.code, keysCheck.message);
    }

    if (
      input.expirationTime !== undefined &&
      input.expirationTime !== null &&
      (typeof input.expirationTime !== 'number' || !Number.isFinite(input.expirationTime))
    ) {
      throw new PushSubscriptionServiceError(
        400,
        'VALIDATION_ERROR',
        'expirationTime must be null or a finite numeric timestamp.'
      );
    }

    const labelCheck = validateOptionalDeviceLabel(input.deviceLabel);
    if ('message' in labelCheck) {
      throw new PushSubscriptionServiceError(400, 'VALIDATION_ERROR', labelCheck.message);
    }

    const platformCheck = validateOptionalPlatform(input.platform);
    if ('message' in platformCheck) {
      throw new PushSubscriptionServiceError(400, 'VALIDATION_ERROR', platformCheck.message);
    }

    // Validate DNS A and AAAA resolution before encrypting or persisting the subscription (F-1)
    const dnsCheck = await validatePushEndpointDns(endpointCheck.normalizedEndpoint, {
      lookupFn: context?.dnsLookupFn,
      timeoutMs: context?.dnsTimeoutMs,
    });
    if ('code' in dnsCheck) {
      throw new PushSubscriptionServiceError(400, dnsCheck.code, dnsCheck.message);
    }

    // Hash and encrypt canonicalized subscription material using dedicated Phase 2A key ring
    let encrypted: ReturnType<typeof PushSubscriptionCryptoService.encryptSubscriptionMaterial>;
    try {
      encrypted = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
        endpoint: dnsCheck.normalizedEndpoint,
        p256dh: keysCheck.p256dh,
        auth: keysCheck.auth,
      });
    } catch (err) {
      if (err instanceof PushSubscriptionCryptoError) {
        if (err.code === 'PUSH_CRYPTO_ENVELOPE_TOO_LARGE') {
          throw new PushSubscriptionServiceError(
            400,
            'PUSH_SUBSCRIPTION_TOO_LARGE',
            'Push subscription material exceeds maximum supported size.'
          );
        }
        throw new PushSubscriptionServiceError(
          503,
          'PUSH_SUBSCRIPTION_CRYPTO_ERROR',
          'Push subscription encryption service is unavailable. Please contact an administrator.'
        );
      }
      throw err;
    }

    const db = context?.prismaClient ?? defaultPrisma;
    const maxLimit = clientConfig.maxSubscriptionsPerUser;
    const safeIp = truncateString(context?.ipAddress, 45);
    const safeUserAgent = truncateString(context?.userAgent, 255);

    const executeTx = async () => {
      return db.$transaction(async (tx: any) => {
        // 1. Serialize concurrent registrations for this user and verify live active status + tenant binding
        let liveUser: { id: string; companyId: string; isActive: boolean } | null = null;
        if (typeof tx.$queryRaw === 'function' && isCanonicalUuid(userId) && isCanonicalUuid(companyId)) {
          const lockedRows = (await tx.$queryRaw`
            SELECT "id", "companyId", "isActive"
            FROM "User"
            WHERE "id" = ${userId}::uuid
              AND "companyId" = ${companyId}::uuid
            FOR UPDATE
          `) as Array<{ id: string; companyId: string; isActive: boolean }>;
          liveUser = lockedRows[0] ?? null;
        } else if (typeof tx.user?.findUnique === 'function') {
          liveUser = await tx.user.findUnique({
            where: { id: userId },
            select: { id: true, companyId: true, isActive: true },
          });
        }

        if (!liveUser || !liveUser.isActive || liveUser.companyId !== companyId) {
          throw new PushSubscriptionServiceError(
            401,
            'ACCOUNT_INACTIVE_OR_REVOKED',
            'Account is inactive or session has been revoked.'
          );
        }

        // 2. Inspect any existing row by global unique endpointHash (for audit-only reassignment tracking)
        const existing = await tx.pushSubscription.findUnique({
          where: { endpointHash: encrypted.endpointHash },
          select: { id: true, companyId: true, userId: true, isActive: true },
        });

        // 3. Enforce per-user active subscription limit strictly excluding this endpointHash
        //    (so refreshing an already-active subscription for the same user never fails at the cap)
        const otherActiveCount = await tx.pushSubscription.count({
          where: {
            companyId,
            userId,
            isActive: true,
            NOT: { endpointHash: encrypted.endpointHash },
          },
        });

        if (otherActiveCount >= maxLimit) {
          throw new PushSubscriptionServiceError(
            409,
            'PUSH_SUBSCRIPTION_LIMIT_REACHED',
            `Maximum active push subscription limit (${maxLimit}) reached for this account. Remove an existing device before registering another.`
          );
        }

        // 4. Atomic upsert / ownership transfer (never stores plaintext secrets)
        const saved = await tx.pushSubscription.upsert({
          where: { endpointHash: encrypted.endpointHash },
          create: {
            companyId,
            userId,
            endpointHash: encrypted.endpointHash,
            endpoint: encrypted.endpoint,
            p256dhEncrypted: encrypted.p256dhEncrypted,
            authEncrypted: encrypted.authEncrypted,
            encryptionKeyVersion: encrypted.encryptionKeyVersion,
            deviceLabel: labelCheck.value,
            platform: platformCheck.value,
            isActive: true,
            consecutiveFailures: 0,
            lastFailureAt: null,
            lastFailureStatus: null,
            revokedAt: null,
            revokedReason: null,
          },
          update: {
            companyId,
            userId,
            endpoint: encrypted.endpoint,
            p256dhEncrypted: encrypted.p256dhEncrypted,
            authEncrypted: encrypted.authEncrypted,
            encryptionKeyVersion: encrypted.encryptionKeyVersion,
            deviceLabel: labelCheck.value,
            platform: platformCheck.value,
            isActive: true,
            consecutiveFailures: 0,
            lastFailureAt: null,
            lastFailureStatus: null,
            revokedAt: null,
            revokedReason: null,
          },
          select: {
            id: true,
            endpointHash: true,
            deviceLabel: true,
            platform: true,
            isActive: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        // 5. Sanitized audit logging (strictly no raw endpoint, p256dh, auth, or cross-tenant identity leakage)
        if (typeof tx.auditLog?.create === 'function') {
          await AuditService.log(
            {
              companyId,
              userId,
              action: 'PUSH_SUBSCRIPTION_REGISTERED',
              entity: 'PushSubscription',
              entityId: saved.id,
              severity: 'INFO',
              correlationId: context?.correlationId,
              ipAddress: safeIp,
              userAgent: safeUserAgent,
              metadata: {
                endpointHash: saved.endpointHash,
                deviceLabel: saved.deviceLabel,
                platform: saved.platform,
                encryptionKeyVersion: encrypted.encryptionKeyVersion,
              },
            },
            tx
          );

          // If an active subscription changed owners (same or different company), record an isolated
          // revocation entry for the previous tenant containing ZERO details about the new owner.
          if (
            existing &&
            existing.isActive &&
            (existing.userId !== userId || existing.companyId !== companyId)
          ) {
            await AuditService.log(
              {
                companyId: existing.companyId,
                userId: existing.userId,
                action: 'PUSH_SUBSCRIPTION_REASSIGNED_AWAY',
                entity: 'PushSubscription',
                entityId: saved.id,
                severity: 'INFO',
                correlationId: context?.correlationId,
                metadata: {
                  endpointHash: saved.endpointHash,
                  reason: 'DEVICE_REASSIGNED',
                },
              },
              tx
            );
          }
        }

        return saved;
      });
    };

    // Retry transient PostgreSQL serialization/deadlock conflicts AND concurrent identical-endpoint
    // INSERT races (P2002 / 23505) at the outer transaction boundary.
    let attempt = 0;
    const maxAttempts = 3;
    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        const saved = await runWithPgTransactionRetry(executeTx, { maxRetries: 2, baseDelayMs: 15 });
        return {
          id: saved.id,
          endpointHash: saved.endpointHash,
          deviceLabel: saved.deviceLabel,
          platform: saved.platform,
          isActive: saved.isActive,
          createdAt:
            saved.createdAt instanceof Date ? saved.createdAt.toISOString() : String(saved.createdAt),
          updatedAt:
            saved.updatedAt instanceof Date ? saved.updatedAt.toISOString() : String(saved.updatedAt),
        };
      } catch (err) {
        if (isPgUniqueViolation(err) && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 15 * attempt));
          continue;
        }
        throw err;
      }
    }

    throw new PushSubscriptionServiceError(
      409,
      'CONCURRENT_TRANSACTION_CONFLICT',
      'A concurrent subscription update conflicted with this request. Please try again.'
    );
  }

  /**
   * Deactivates ONLY the authenticated user's own subscription matching the validated
   * endpointHash (or hashed HTTPS endpoint) within their authoritative company.
   * Idempotent and never reveals whether another user's endpoint exists.
   */
  static async deactivateCurrentDeviceSubscription(
    actor: AuthUser,
    identifier: { endpointHash?: unknown; endpoint?: unknown },
    context?: PushServiceExecutionContext
  ): Promise<DeletePushSubscriptionResponse> {
    const { userId, companyId } = resolveActorIds(actor);

    let resolvedHash: string | null = null;
    if (identifier.endpointHash !== undefined && identifier.endpointHash !== null) {
      if (typeof identifier.endpointHash !== 'string') {
        throw new PushSubscriptionServiceError(
          400,
          'INVALID_ENDPOINT_HASH',
          'endpointHash must be a valid 64-character lowercase hexadecimal SHA-256 digest.'
        );
      }
      const trimmedHash = identifier.endpointHash.trim().toLowerCase();
      if (!isValidEndpointHash(trimmedHash)) {
        throw new PushSubscriptionServiceError(
          400,
          'INVALID_ENDPOINT_HASH',
          'endpointHash must be a valid 64-character lowercase hexadecimal SHA-256 digest.'
        );
      }
      resolvedHash = trimmedHash;
    } else if (identifier.endpoint !== undefined && identifier.endpoint !== null) {
      const endpointCheck = validatePushEndpointUrl(identifier.endpoint);
      if ('code' in endpointCheck) {
        throw new PushSubscriptionServiceError(400, endpointCheck.code, endpointCheck.message);
      }
      resolvedHash = hashPushEndpoint(endpointCheck.normalizedEndpoint);
    } else {
      throw new PushSubscriptionServiceError(
        400,
        'VALIDATION_ERROR',
        'A valid endpointHash or endpoint is required to remove the current device subscription.'
      );
    }

    const db = context?.prismaClient ?? defaultPrisma;
    const now = new Date();
    const result = await db.pushSubscription.updateMany({
      where: {
        companyId,
        userId,
        endpointHash: resolvedHash,
        isActive: true,
      },
      data: {
        isActive: false,
        revokedAt: now,
        revokedReason: 'USER_UNSUBSCRIBED',
      },
    });

    if (result.count > 0 && typeof db.auditLog?.create === 'function') {
      await AuditService.log(
        {
          companyId,
          userId,
          action: 'PUSH_SUBSCRIPTION_DEACTIVATED',
          entity: 'PushSubscription',
          severity: 'INFO',
          correlationId: context?.correlationId,
          ipAddress: truncateString(context?.ipAddress, 45),
          userAgent: truncateString(context?.userAgent, 255),
          metadata: {
            endpointHash: resolvedHash,
            reason: 'USER_UNSUBSCRIBED',
          },
        },
        db
      ).catch(() => null);
    }

    return {
      success: true,
      deactivated: result.count > 0,
    };
  }

  /**
   * Deactivates ALL active subscriptions belonging strictly to the authenticated user
   * within their current company. Idempotent when 0 active subscriptions exist.
   */
  static async deactivateAllUserSubscriptions(
    actor: AuthUser,
    context?: PushServiceExecutionContext
  ): Promise<DeleteAllPushSubscriptionsResponse> {
    const { userId, companyId } = resolveActorIds(actor);
    const db = context?.prismaClient ?? defaultPrisma;
    const now = new Date();

    const result = await db.pushSubscription.updateMany({
      where: {
        companyId,
        userId,
        isActive: true,
      },
      data: {
        isActive: false,
        revokedAt: now,
        revokedReason: 'USER_REVOKED_ALL',
      },
    });

    if (result.count > 0 && typeof db.auditLog?.create === 'function') {
      await AuditService.log(
        {
          companyId,
          userId,
          action: 'PUSH_SUBSCRIPTION_REVOKED_ALL',
          entity: 'PushSubscription',
          severity: 'INFO',
          correlationId: context?.correlationId,
          ipAddress: truncateString(context?.ipAddress, 45),
          userAgent: truncateString(context?.userAgent, 255),
          metadata: {
            deactivatedCount: result.count,
            reason: 'USER_REVOKED_ALL',
          },
        },
        db
      ).catch(() => null);
    }

    return {
      success: true,
      deactivatedCount: result.count,
    };
  }

  /**
   * Fail-safe lifecycle helper for logout & account-switching flows.
   * Strictly scoped to (companyId, userId, endpointHash). Never throws so authentication
   * or session invalidation is never disrupted.
   */
  static async deactivateDeviceForUserSafely(params: {
    companyId: string;
    userId: string;
    endpointHash: string;
    reason: 'USER_LOGOUT' | 'ACCOUNT_SWITCHED';
    correlationId?: string;
    ipAddress?: string;
    userAgent?: string;
    prismaClient?: PrismaClient;
  }): Promise<number> {
    try {
      if (
        !params.companyId ||
        !params.userId ||
        !isValidEndpointHash(params.endpointHash.trim().toLowerCase())
      ) {
        return 0;
      }

      const db = params.prismaClient ?? defaultPrisma;
      if (typeof db?.pushSubscription?.updateMany !== 'function') {
        return 0;
      }

      const normalizedHash = params.endpointHash.trim().toLowerCase();
      const result = await db.pushSubscription.updateMany({
        where: {
          companyId: params.companyId,
          userId: params.userId,
          endpointHash: normalizedHash,
          isActive: true,
        },
        data: {
          isActive: false,
          revokedAt: new Date(),
          revokedReason: params.reason,
        },
      });

      if (result.count > 0 && typeof db.auditLog?.create === 'function') {
        await AuditService.log(
          {
            companyId: params.companyId,
            userId: params.userId,
            action: 'PUSH_SUBSCRIPTION_DEACTIVATED',
            entity: 'PushSubscription',
            severity: 'INFO',
            correlationId: params.correlationId,
            ipAddress: truncateString(params.ipAddress, 45),
            userAgent: truncateString(params.userAgent, 255),
            metadata: {
              endpointHash: normalizedHash,
              reason: params.reason,
            },
          },
          db
        ).catch(() => null);
      }

      return result.count;
    } catch {
      return 0;
    }
  }

  /**
   * Tenant-scoped lifecycle helper executed whenever a User account is deactivated.
   * Deactivates all active subscriptions for that user within their company only.
   */
  static async deactivateAllForUserDeactivation(params: {
    companyId: string;
    userId: string;
    actorUserId?: string;
    correlationId?: string;
    tx?: any;
  }): Promise<number> {
    const client = params.tx ?? defaultPrisma;
    if (typeof client?.pushSubscription?.updateMany !== 'function') {
      return 0;
    }

    const result = await client.pushSubscription.updateMany({
      where: {
        companyId: params.companyId,
        userId: params.userId,
        isActive: true,
      },
      data: {
        isActive: false,
        revokedAt: new Date(),
        revokedReason: 'USER_DEACTIVATED',
      },
    });

    if (result.count > 0 && typeof client.auditLog?.create === 'function') {
      await AuditService.log(
        {
          companyId: params.companyId,
          userId: params.actorUserId || params.userId,
          action: 'PUSH_SUBSCRIPTION_REVOKED_USER_DEACTIVATED',
          entity: 'PushSubscription',
          entityId: params.userId,
          severity: 'WARN',
          correlationId: params.correlationId,
          metadata: {
            targetUserId: params.userId,
            deactivatedCount: result.count,
            reason: 'USER_DEACTIVATED',
          },
        },
        client
      ).catch(() => null);
    }

    return result.count;
  }
}
