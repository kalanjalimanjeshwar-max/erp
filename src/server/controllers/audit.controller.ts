import { Request, Response, NextFunction } from 'express';
import { AuditSeverity } from '../../shared/types.js';
import { AuditService } from '../services/audit.service.js';
import { isCanonicalUuid } from '../db/tx-safety.js';

const VALID_SEVERITIES = new Set<AuditSeverity>(['INFO', 'WARN', 'CRITICAL']);

export class AuditController {
  /**
   * GET /api/audit-logs
   * Strictly returns audit logs for the authenticated user's company.
   * Supports enhanced filters (fromDate, toDate, action, entity, severity, userId, correlationId, limit, offset).
   * Returns EnhancedAuditLogResponse when paginated=true|includeMeta=true; otherwise returns legacy array with X-Total-Count header.
   */
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const companyId = req.user!.companyId;

      const rawLimit = req.query.limit !== undefined ? String(req.query.limit).trim() : undefined;
      const rawOffset = req.query.offset !== undefined ? String(req.query.offset).trim() : undefined;

      let limit = 50;
      if (rawLimit !== undefined && rawLimit !== '') {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'limit must be a positive integer.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        limit = Math.min(parsed, 200);
      }

      let offset = 0;
      if (rawOffset !== undefined && rawOffset !== '') {
        const parsed = Number(rawOffset);
        if (!Number.isInteger(parsed) || parsed < 0) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'offset must be a non-negative integer.',
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        offset = parsed;
      }

      const rawSeverity =
        typeof req.query.severity === 'string' && req.query.severity.trim()
          ? req.query.severity.trim().toUpperCase()
          : undefined;
      let severity: AuditSeverity | undefined;
      if (rawSeverity) {
        if (!VALID_SEVERITIES.has(rawSeverity as AuditSeverity)) {
          res.status(400).json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid severity "${rawSeverity}". Allowed: INFO, WARN, CRITICAL.`,
              timestamp: new Date().toISOString(),
            },
          });
          return;
        }
        severity = rawSeverity as AuditSeverity;
      }

      const rawUserId =
        typeof req.query.userId === 'string' && req.query.userId.trim()
          ? req.query.userId.trim()
          : undefined;
      if (rawUserId && !isCanonicalUuid(rawUserId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_USER_ID',
            message: 'userId filter must be a valid UUID.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const entity =
        typeof req.query.entity === 'string' && req.query.entity.trim()
          ? req.query.entity.trim()
          : undefined;
      const action =
        typeof req.query.action === 'string' && req.query.action.trim()
          ? req.query.action.trim()
          : undefined;
      const correlationId =
        typeof req.query.correlationId === 'string' && req.query.correlationId.trim()
          ? req.query.correlationId.trim()
          : undefined;
      const fromDate =
        typeof req.query.fromDate === 'string' && req.query.fromDate.trim()
          ? req.query.fromDate.trim()
          : undefined;
      const toDate =
        typeof req.query.toDate === 'string' && req.query.toDate.trim()
          ? req.query.toDate.trim()
          : undefined;

      const result = await AuditService.queryCompanyAuditLogs(companyId, {
        fromDate,
        toDate,
        action,
        entity,
        severity,
        userId: rawUserId,
        correlationId,
        limit,
        offset,
      });

      res.setHeader('X-Total-Count', String(result.totalCount));

      const wantsEnvelope =
        req.query.paginated === 'true' || req.query.includeMeta === 'true';
      if (wantsEnvelope) {
        res.status(200).json(result);
        return;
      }

      res.status(200).json(result.logs);
    } catch (error) {
      next(error);
    }
  }
}
