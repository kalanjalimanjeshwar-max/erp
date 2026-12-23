import type { Request, Response, NextFunction } from 'express';
import type { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import type { ApiErrorResponse } from '../../shared/types.js';

/**
 * CoreERP Phase 11D — Backup & Restore Security Middleware
 *
 * - `requireLiveSuperAdmin`: verifies session role AND re-checks PostgreSQL directly to confirm
 *   the actor is still an active `SUPER_ADMIN` belonging to the same company.
 * - `createBackupRateLimiter`: in-memory sliding-window rate limiter returning `429` with
 *   `Retry-After` header to throttle downloads, uploads, passphrase verification, and restores.
 */

interface RateBucket {
  timestamps: number[];
}

const activeLimiters: Array<Map<string, RateBucket>> = [];

export function resetBackupRateLimitersForTesting(): void {
  for (const store of activeLimiters) {
    store.clear();
  }
}

export interface BackupRateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyFn?: (req: Request) => string;
  message?: string;
}

export function createBackupRateLimiter(options: BackupRateLimiterOptions) {
  const buckets = new Map<string, RateBucket>();
  activeLimiters.push(buckets);

  return (req: Request, res: Response<ApiErrorResponse>, next: NextFunction): void => {
    const now = Date.now();
    const windowStart = now - options.windowMs;
    const identity = options.keyFn
      ? options.keyFn(req)
      : `${req.user?.userId || 'anon'}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
    const key = `${options.keyPrefix}:${identity}`;

    // Periodic bounded sweep so buckets map never grows unbounded
    if (buckets.size > 2000) {
      for (const [bKey, bVal] of buckets.entries()) {
        const recent = bVal.timestamps.filter((ts) => ts > windowStart);
        if (recent.length === 0) {
          buckets.delete(bKey);
        } else {
          bVal.timestamps = recent;
        }
      }
    }

    const bucket = buckets.get(key) || { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

    if (bucket.timestamps.length >= options.maxRequests) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message:
            options.message ||
            `Too many backup or restore requests. Please wait ${retryAfterSeconds} seconds and try again.`,
          timestamp: new Date().toISOString(),
        },
      });
      return;
    }

    bucket.timestamps.push(now);
    buckets.set(key, bucket);
    next();
  };
}

/**
 * Resolves optional injected PrismaClient for testing while defaulting to live production Prisma.
 */
function resolvePrismaFromRequest(req: Request): PrismaClient {
  const injected = req.app?.locals?.prismaClient as PrismaClient | undefined;
  return injected ?? defaultPrisma;
}

/**
 * Enforces strict live `SUPER_ADMIN` authorization against PostgreSQL on every backup/restore call.
 */
export async function requireLiveSuperAdmin(
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): Promise<void> {
  const timestamp = new Date().toISOString();

  if (!req.user) {
    res.status(401).json({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required.',
        timestamp,
      },
    });
    return;
  }

  if (req.user.isPreview) {
    res.status(403).json({
      error: {
        code: 'SUPER_ADMIN_REQUIRED',
        message: 'Backup and restore operations are unavailable in preview mode.',
        timestamp,
      },
    });
    return;
  }

  if (req.user.role !== 'SUPER_ADMIN') {
    res.status(403).json({
      error: {
        code: 'SUPER_ADMIN_REQUIRED',
        message: 'Access denied. Only an active Super Admin may manage backups or restores.',
        timestamp,
      },
    });
    return;
  }

  try {
    const db = resolvePrismaFromRequest(req);
    const liveUser = await db.user.findUnique({
      where: { id: req.user.userId },
      select: { id: true, companyId: true, role: true, isActive: true },
    });

    if (!liveUser || !liveUser.isActive) {
      res.status(401).json({
        error: {
          code: 'ACCOUNT_INACTIVE_OR_REVOKED',
          message: 'Account is inactive or has been revoked.',
          timestamp,
        },
      });
      return;
    }

    if (liveUser.role !== 'SUPER_ADMIN' || liveUser.companyId !== req.user.companyId) {
      res.status(403).json({
        error: {
          code: 'SUPER_ADMIN_REQUIRED',
          message: 'Access denied. Live Super Admin authorization in this company is required.',
          timestamp,
        },
      });
      return;
    }

    next();
  } catch (err) {
    next(err);
  }
}

export const backupDownloadRateLimiter = createBackupRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 20,
  keyPrefix: 'backup-dl',
  message: 'Too many backup download attempts. Please wait a moment and try again.',
});

export const backupMutationRateLimiter = createBackupRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  keyPrefix: 'backup-mut',
  message: 'Too many backup management requests. Please wait before trying again.',
});

export const backupVerifyOrRestoreRateLimiter = createBackupRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 12,
  keyPrefix: 'backup-verify-restore',
  message: 'Too many backup verification or restore attempts. Please wait before retrying.',
});

export const setupRecoveryRateLimiter = createBackupRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 12,
  keyPrefix: 'setup-recovery',
  keyFn: (req) => req.ip || req.socket?.remoteAddress || 'unknown',
  message: 'Too many fresh-installation recovery attempts. Please wait before retrying.',
});
