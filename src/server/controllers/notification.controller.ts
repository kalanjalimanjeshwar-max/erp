import { Request, Response } from 'express';
import { z } from 'zod';
import { isCanonicalUuid } from '../db/tx-safety.js';
import {
  NotificationService,
  NotificationServiceError,
} from '../services/notification.service.js';
import { AuthUser } from '../../shared/types.js';

const optionalQueryBoolean = z.preprocess((val) => {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lowered = val.trim().toLowerCase();
    if (lowered === 'true' || lowered === '1') return true;
    if (lowered === 'false' || lowered === '0') return false;
  }
  return val;
}, z.boolean().optional());

const listNotificationsQuerySchema = z.object({
  limit: z.preprocess(
    (val) => (val === undefined || val === '' ? undefined : Number(val)),
    z.number().int().min(1).max(100).optional()
  ),
  offset: z.preprocess(
    (val) => (val === undefined || val === '' ? undefined : Number(val)),
    z.number().int().min(0).max(10_000).optional()
  ),
  includeDismissed: optionalQueryBoolean,
  unreadOnly: optionalQueryBoolean,
});

function sendNotificationError(res: Response, err: unknown, fallbackCode: string): void {
  const timestamp = new Date().toISOString();
  if (err instanceof NotificationServiceError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        timestamp,
      },
    });
    return;
  }

  const status = (err as { statusCode?: number }).statusCode || 500;
  res.status(status).json({
    error: {
      code: fallbackCode,
      message: status >= 500 ? 'Unable to process notification request.' : (err as Error).message,
      timestamp,
    },
  });
}

export class NotificationController {
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.isPreview) {
        res.status(403).json({
          error: {
            code: 'PREVIEW_MODE_READ_ONLY',
            message: 'Preview sessions cannot access live notifications.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const parsed = listNotificationsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: 'INVALID_NOTIFICATION_QUERY',
            message: 'Invalid notification query parameters.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await NotificationService.listNotifications(actor, parsed.data);
      res.json(result);
    } catch (err: unknown) {
      sendNotificationError(res, err, 'NOTIFICATIONS_LIST_FAILED');
    }
  }

  static async getUnreadCount(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.isPreview) {
        res.status(403).json({
          error: {
            code: 'PREVIEW_MODE_READ_ONLY',
            message: 'Preview sessions cannot access live notifications.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const unreadCount = await NotificationService.getUnreadCount(actor);
      res.json({ unreadCount });
    } catch (err: unknown) {
      sendNotificationError(res, err, 'NOTIFICATIONS_UNREAD_COUNT_FAILED');
    }
  }

  static async markAsRead(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.isPreview) {
        res.status(403).json({
          error: {
            code: 'PREVIEW_MODE_READ_ONLY',
            message: 'Preview sessions cannot modify live notifications.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const notificationId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!isCanonicalUuid(notificationId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_NOTIFICATION_ID',
            message: 'Invalid notification ID format.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await NotificationService.markAsRead(actor, notificationId);
      res.json(result);
    } catch (err: unknown) {
      sendNotificationError(res, err, 'NOTIFICATION_MARK_READ_FAILED');
    }
  }

  static async markAllAsRead(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.isPreview) {
        res.status(403).json({
          error: {
            code: 'PREVIEW_MODE_READ_ONLY',
            message: 'Preview sessions cannot modify live notifications.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await NotificationService.markAllAsRead(actor);
      res.json(result);
    } catch (err: unknown) {
      sendNotificationError(res, err, 'NOTIFICATION_MARK_ALL_READ_FAILED');
    }
  }

  static async dismiss(req: Request, res: Response): Promise<void> {
    try {
      const actor = req.user as AuthUser;
      if (actor.isPreview) {
        res.status(403).json({
          error: {
            code: 'PREVIEW_MODE_READ_ONLY',
            message: 'Preview sessions cannot modify live notifications.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const notificationId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!isCanonicalUuid(notificationId)) {
        res.status(400).json({
          error: {
            code: 'INVALID_NOTIFICATION_ID',
            message: 'Invalid notification ID format.',
            timestamp: new Date().toISOString(),
          },
        });
        return;
      }

      const result = await NotificationService.dismissNotification(actor, notificationId);
      res.json(result);
    } catch (err: unknown) {
      sendNotificationError(res, err, 'NOTIFICATION_DISMISS_FAILED');
    }
  }
}
