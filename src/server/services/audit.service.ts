import { prisma } from '../db/client.js';
import { AuditSeverity } from '../../shared/types.js';

// Explicit allowlist of non-secret audit metadata keys whose names contain substrings
// matched by SENSITIVE_KEY_PATTERNS (e.g., `authorizedAt` matches `/auth/i`).
// Values remain subject to recursive sanitization so embedded credentials are scrubbed.
const ALLOWED_AUDIT_METADATA_KEYS = new Set(['authorizedAt']);

// Structured metadata keys that legitimately carry non-secret 64-character SHA-256 hashes/digests
const ALLOWED_HASH_METADATA_KEY_PATTERN = /(sha256|hash|digest)$/i;

// Keys that must NEVER be written to audit log records
const SENSITIVE_KEY_PATTERNS = [
  /password/i,
  /passwordhash/i,
  /secret/i,
  /token/i,
  /apikey/i,
  /privatekey/i,
  /auth/i,
  /authorization/i,
  /session/i,
  /cookie/i,
  /bridgetoken/i,
  /smstoken/i,
  /creditcard/i,
  /cvv/i,
  /pin/i,
  /p256dh/i,
  /vapid/i,
];

/**
 * Defense-in-depth redaction for free-text logs, error messages, journals, and audit strings.
 * Strips PostgreSQL credentials, Bearer/JWT tokens, encrypted bank envelopes, and raw 64-hex keys
 * while preserving non-secret diagnostics and error codes.
 */
export function sanitizeSensitiveText(
  input: string,
  options?: { preserveHexHashes?: boolean }
): string {
  let out = input
    .replace(/(postgresql|postgres):\/\/[^@\s]+@/gi, '$1://***:***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/enc:v\d+:[^\s"'`]+/gi, '[REDACTED_CIPHERTEXT]');

  if (!options?.preserveHexHashes) {
    out = out.replace(/(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, '[REDACTED_KEY]');
  }
  return out;
}

/**
 * Deeply sanitizes metadata objects to remove passwords, tokens, and secrets before persistence
 */
export function sanitizeAuditMetadata(data: unknown, parentKey?: string): unknown {
  if (data === null || data === undefined) {
    return data;
  }

  if (typeof data === 'string') {
    const preserveHexHashes =
      typeof parentKey === 'string' && ALLOWED_HASH_METADATA_KEY_PATTERN.test(parentKey);
    return sanitizeSensitiveText(data, { preserveHexHashes });
  }

  if (Array.isArray(data)) {
    return data.map((item) => sanitizeAuditMetadata(item, parentKey));
  }

  if (typeof data === 'object') {
    const sanitizedObj: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const isSensitiveKey =
        !ALLOWED_AUDIT_METADATA_KEYS.has(key) &&
        SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
      if (isSensitiveKey) {
        sanitizedObj[key] = '[REDACTED]';
      } else {
        sanitizedObj[key] = sanitizeAuditMetadata(value, key);
      }
    }
    return sanitizedObj;
  }

  return data;
}

export interface CreateAuditEntryInput {
  companyId?: string | null;
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  severity?: AuditSeverity;
  correlationId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | string | null;
  details?: Record<string, unknown> | string | null;
}

export class AuditService {
  /**
   * Persists an audit log entry after strictly sanitizing all metadata to prevent secret leakage.
   * Supports an optional Prisma transaction client (txClient) to enable atomic audit logging
   * within database business transactions. If omitted, uses the default global prisma client.
   */
  static async log(input: CreateAuditEntryInput, txClient?: any) {
    let sanitizedDetails: string | undefined = undefined;
    const rawData = input.metadata ?? input.details;

    if (rawData) {
      if (typeof rawData === 'string') {
        try {
          const parsed = JSON.parse(rawData);
          sanitizedDetails = JSON.stringify(sanitizeAuditMetadata(parsed));
        } catch {
          sanitizedDetails = String(sanitizeAuditMetadata(rawData));
        }
      } else {
        sanitizedDetails = JSON.stringify(sanitizeAuditMetadata(rawData));
      }
    }

    const client = (txClient || prisma) as typeof prisma;
    return client.auditLog.create({
      data: {
        companyId: input.companyId || null,
        userId: input.userId || null,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId || null,
        severity: input.severity || 'INFO',
        correlationId: input.correlationId || null,
        ipAddress: input.ipAddress || null,
        userAgent: input.userAgent || null,
        details: sanitizedDetails || null,
      },
    });
  }

  /**
   * Retrieves audit logs strictly scoped to a specific company (legacy array helper).
   * Prevents any cross-company visibility of audit trails.
   */
  static async getCompanyAuditLogs(
    companyId: string,
    options?: { limit?: number; offset?: number; entity?: string }
  ) {
    if (!companyId) {
      throw new Error('companyId is mandatory for querying company audit records.');
    }

    const where: { companyId: string; entity?: string } = {
      companyId,
    };

    if (options?.entity) {
      where.entity = options.entity;
    }

    return prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: options?.limit || 50,
      skip: options?.offset || 0,
      include: {
        user: {
          select: {
            id: true,
            email: true,
            fullName: true,
            role: true,
          },
        },
      },
    });
  }

  /**
   * Batch 9 Enhanced Audit Trail query with full server-side filtering and pagination metadata.
   * Strictly tenant-scoped to companyId.
   */
  static async queryCompanyAuditLogs(
    companyId: string,
    filters?: {
      fromDate?: string;
      toDate?: string;
      action?: string;
      entity?: string;
      severity?: AuditSeverity;
      userId?: string;
      correlationId?: string;
      limit?: number;
      offset?: number;
    }
  ): Promise<{
    logs: any[];
    totalCount: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }> {
    if (!companyId) {
      throw new Error('companyId is mandatory for querying company audit records.');
    }

    const limit = Math.min(Math.max(1, filters?.limit ?? 50), 200);
    const offset = Math.max(0, filters?.offset ?? 0);

    const where: Record<string, any> = { companyId };

    if (filters?.entity && filters.entity.trim()) {
      where.entity = filters.entity.trim();
    }
    if (filters?.action && filters.action.trim()) {
      where.action = { contains: filters.action.trim(), mode: 'insensitive' };
    }
    if (filters?.severity) {
      where.severity = filters.severity;
    }
    if (filters?.userId && filters.userId.trim()) {
      where.userId = filters.userId.trim();
    }
    if (filters?.correlationId && filters.correlationId.trim()) {
      where.correlationId = filters.correlationId.trim();
    }

    if (filters?.fromDate || filters?.toDate) {
      const createdAt: Record<string, Date> = {};
      if (filters.fromDate) {
        const d = new Date(`${filters.fromDate}T00:00:00.000Z`);
        if (Number.isNaN(d.getTime())) {
          const err = new Error(`Invalid fromDate "${filters.fromDate}". Expected YYYY-MM-DD.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        createdAt.gte = d;
      }
      if (filters.toDate) {
        const d = new Date(`${filters.toDate}T00:00:00.000Z`);
        if (Number.isNaN(d.getTime())) {
          const err = new Error(`Invalid toDate "${filters.toDate}". Expected YYYY-MM-DD.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const nextDay = new Date(d.getTime() + 86_400_000);
        createdAt.lt = nextDay;
      }
      if (createdAt.gte && createdAt.lt && createdAt.gte.getTime() >= createdAt.lt.getTime()) {
        const err = new Error('fromDate cannot be after toDate.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      where.createdAt = createdAt;
    }

    const [logs, totalCount] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        include: {
          user: {
            select: {
              id: true,
              email: true,
              fullName: true,
              role: true,
            },
          },
        },
      }),
      typeof prisma.auditLog.count === 'function'
        ? prisma.auditLog.count({ where })
        : Promise.resolve(-1),
    ]);

    const resolvedTotal = totalCount >= 0 ? totalCount : logs.length;

    return {
      logs,
      totalCount: resolvedTotal,
      limit,
      offset,
      hasMore: offset + logs.length < resolvedTotal,
    };
  }

  /**
   * Safe audit log retention cleanup
   * Deletes audit logs older than the specified retention window for a given company
   */
  static async purgeExpiredLogs(companyId: string, retentionDays: number) {
    if (!companyId) {
      throw new Error('companyId is required for audit log retention purge.');
    }
    if (retentionDays < 90) {
      throw new Error('Regulatory retention policy mandates keeping audit records for at least 90 days.');
    }

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

    return prisma.auditLog.deleteMany({
      where: {
        companyId,
        createdAt: {
          lt: cutoffDate,
        },
      },
    });
  }
}
