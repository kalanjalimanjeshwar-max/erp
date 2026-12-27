import type { Request, Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  createBackupRateLimiter,
  resetBackupRateLimitersForTesting,
} from '../middleware/backup-security.middleware.js';
import {
  PushSubscriptionService,
  PushSubscriptionServiceError,
} from '../services/push-subscription.service.js';
import { PushSubscriptionCryptoError } from '../security/push-subscription-crypto.service.js';
import {
  type PushDnsLookupFn,
  PUSH_AUTH_MAX_LENGTH,
  PUSH_DEVICE_LABEL_MAX_LENGTH,
  PUSH_ENDPOINT_MAX_LENGTH,
  PUSH_P256DH_MAX_LENGTH,
  PUSH_PLATFORM_MAX_LENGTH,
} from '../security/push-endpoint-validator.js';
import type { AuthUser } from '../../shared/types.js';

const registerPushSubscriptionBodySchema = z
  .object({
    endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX_LENGTH),
    expirationTime: z.number().finite().nullable().optional(),
    keys: z
      .object({
        p256dh: z.string().min(1).max(PUSH_P256DH_MAX_LENGTH),
        auth: z.string().min(1).max(PUSH_AUTH_MAX_LENGTH),
      })
      .strict(),
    deviceLabel: z.string().max(PUSH_DEVICE_LABEL_MAX_LENGTH).nullable().optional(),
    platform: z.string().max(PUSH_PLATFORM_MAX_LENGTH).nullable().optional(),
  })
  .strict();

const deletePushSubscriptionBodySchema = z
  .object({
    endpointHash: z.string().min(1).max(128).optional(),
    endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX_LENGTH).optional(),
  })
  .strict();

function resolvePushRateLimitIdentity(req: Request): string {
  const companyId = req.user?.companyId || 'anon';
  const userId = req.user?.userId || req.user?.id || 'anon';
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return `${companyId}:${userId}:${ip}`;
}

export const pushConfigRateLimiter = createBackupRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
  keyPrefix: 'push-config',
  keyFn: resolvePushRateLimitIdentity,
  message: 'Too many push configuration requests. Please wait a moment and try again.',
});

export const pushSubscriptionMutationRateLimiter = createBackupRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: 'push-sub-mut',
  keyFn: resolvePushRateLimitIdentity,
  message: 'Too many push subscription update requests. Please wait before trying again.',
});

export const resetPushRateLimitersForTesting = resetBackupRateLimitersForTesting;

function resolveInjectedPrisma(req: Request): PrismaClient | undefined {
  return req.app?.locals?.prismaClient as PrismaClient | undefined;
}

function sendPushError(res: Response, err: unknown, fallbackCode: string): void {
  const timestamp = new Date().toISOString();

  if (err instanceof PushSubscriptionServiceError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        timestamp,
      },
    });
    return;
  }

  if (err instanceof PushSubscriptionCryptoError) {
    res.status(503).json({
      error: {
        code: 'PUSH_SUBSCRIPTION_CRYPTO_ERROR',
        message:
          'Push subscription encryption service is temporarily unavailable. Please contact an administrator.',
        timestamp,
      },
    });
    return;
  }

  res.status(500).json({
    error: {
      code: fallbackCode,
      message: 'Unable to process push subscription request.',
      timestamp,
    },
  });
}

function rejectIfPreview(actor: AuthUser | undefined, res: Response, actionLabel: string): boolean {
  if (!actor) {
    res.status(401).json({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required.',
        timestamp: new Date().toISOString(),
      },
    });
    return true;
  }
  if (actor.isPreview) {
    res.status(403).json({
      error: {
        code: 'PREVIEW_MODE_READ_ONLY',
        message: `Preview sessions cannot ${actionLabel} live push notification subscriptions.`,
        timestamp: new Date().toISOString(),
      },
    });
    return true;
  }
  return false;
}

export class PushSubscriptionController {
  /**
   * GET /api/notifications/push/config
   * Returns only safe client Web Push configuration (enabled flag, VAPID public key when enabled,
   * and configured per-user cap). Never exposes private keys or encryption keys.
   */
  static async getConfig(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser | undefined;
      if (rejectIfPreview(actor, res, 'access')) {
        return;
      }

      const config = PushSubscriptionService.getClientConfig();
      res.status(200).json(config);
    } catch (err: unknown) {
      sendPushError(res, err, 'PUSH_CONFIG_FETCH_FAILED');
    }
  }

  /**
   * POST /api/notifications/push/subscriptions
   * Strictly validates, hashes, encrypts, and atomically upserts/transfers the authenticated
   * user's current device push subscription. Always returns HTTP 200 on success with safe metadata
   * so existing endpoint ownership state is never disclosed.
   */
  static async register(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser | undefined;
      if (rejectIfPreview(actor, res, 'register')) {
        return;
      }

      const parsed = registerPushSubscriptionBodySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid push subscription payload provided.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await PushSubscriptionService.registerSubscription(actor!, parsed.data, {
        correlationId: req.correlationId,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.get('User-Agent'),
        prismaClient: resolveInjectedPrisma(req),
        dnsLookupFn: req.app?.locals?.pushDnsLookupFn as PushDnsLookupFn | undefined,
        dnsTimeoutMs: req.app?.locals?.pushDnsTimeoutMs as number | undefined,
      });

      res.status(200).json(result);
    } catch (err: unknown) {
      sendPushError(res, err, 'PUSH_SUBSCRIPTION_REGISTER_FAILED');
    }
  }

  /**
   * DELETE /api/notifications/push/subscriptions
   * Idempotently deactivates ONLY the authenticated user's own current-device subscription
   * identified by a validated endpointHash (or validated HTTPS endpoint hashed server-side).
   */
  static async deleteCurrent(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser | undefined;
      if (rejectIfPreview(actor, res, 'remove')) {
        return;
      }

      const bodyObj =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const hasBodyKeys = Object.keys(bodyObj).length > 0;

      let candidate: { endpointHash?: unknown; endpoint?: unknown };
      if (hasBodyKeys) {
        const parsed = deletePushSubscriptionBodySchema.safeParse(bodyObj);
        if (!parsed.success) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Invalid push subscription deletion payload provided.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        candidate = parsed.data;
      } else if (typeof req.query.endpointHash === 'string' && req.query.endpointHash.trim()) {
        candidate = { endpointHash: req.query.endpointHash };
      } else {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'A valid endpointHash or endpoint is required.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      if (candidate.endpointHash !== undefined && candidate.endpoint !== undefined) {
        res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Provide either endpointHash or endpoint, not both.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await PushSubscriptionService.deactivateCurrentDeviceSubscription(
        actor!,
        candidate,
        {
          correlationId: req.correlationId,
          ipAddress: req.ip || req.socket?.remoteAddress,
          userAgent: req.get('User-Agent'),
          prismaClient: resolveInjectedPrisma(req),
        }
      );

      res.status(200).json(result);
    } catch (err: unknown) {
      sendPushError(res, err, 'PUSH_SUBSCRIPTION_DELETE_FAILED');
    }
  }

  /**
   * DELETE /api/notifications/push/subscriptions/all
   * Idempotently deactivates all active push subscriptions for the authenticated user
   * strictly within their current company.
   */
  static async deleteAll(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser | undefined;
      if (rejectIfPreview(actor, res, 'remove')) {
        return;
      }

      const result = await PushSubscriptionService.deactivateAllUserSubscriptions(actor!, {
        correlationId: req.correlationId,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.get('User-Agent'),
        prismaClient: resolveInjectedPrisma(req),
      });

      res.status(200).json(result);
    } catch (err: unknown) {
      sendPushError(res, err, 'PUSH_SUBSCRIPTION_DELETE_ALL_FAILED');
    }
  }
}
