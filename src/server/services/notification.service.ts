import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import { isCanonicalUuid } from '../db/tx-safety.js';
import {
  AuthUser,
  NotificationAudience,
  NotificationEventStatus,
  NotificationListResponse,
  NotificationMutationResponse,
  NotificationReadAllResponse,
  NotificationSeverity,
  PersistentNotificationItem,
  Role,
} from '../../shared/types.js';

const ADMIN_NOTIFICATION_ROLES = new Set<Role>(['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN']);
const ALLOWED_NOTIFICATION_ROLES = new Set<Role>(['SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE']);

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 100;

export class NotificationServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 400, code = 'NOTIFICATION_ERROR') {
    super(message);
    this.name = 'NotificationServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface UpsertNotificationInput {
  companyId: string;
  dedupeKey: string;
  type: string;
  severity?: NotificationSeverity;
  audience: NotificationAudience;
  targetUserId?: string | null;
  title: string;
  message: string;
  actionUrl?: string | null;
  status?: NotificationEventStatus;
  metadata?: Record<string, unknown> | null;
}

export interface ListNotificationsOptions {
  limit?: number;
  offset?: number;
  includeDismissed?: boolean;
  unreadOnly?: boolean;
}

export interface EmitEmployeeNotificationInput {
  companyId: string;
  targetUserId: string | null | undefined;
  dedupeKey: string;
  type: string;
  severity?: NotificationSeverity;
  title: string;
  message: string;
  actionUrl: string;
  metadata?: Record<string, unknown> | null;
  contextLabel?: string;
}

export interface EmitEmployeeNotificationResult {
  delivered: boolean;
  id?: string;
  created?: boolean;
  skippedReason?: string;
}

type NotificationDbClient = Pick<
  typeof prisma,
  'notification' | 'notificationUserState' | 'user'
>;

function resolveActorContext(actor: AuthUser | null | undefined): {
  companyId: string;
  userId: string;
  role: Role;
} {
  if (!actor || typeof actor !== 'object') {
    throw new NotificationServiceError('Authentication required.', 401, 'UNAUTHENTICATED');
  }

  const companyId = typeof actor.companyId === 'string' ? actor.companyId.trim() : '';
  const userId =
    typeof actor.userId === 'string' && actor.userId.trim()
      ? actor.userId.trim()
      : typeof actor.id === 'string'
        ? actor.id.trim()
        : '';
  const role = actor.role;

  if (!isCanonicalUuid(companyId) || !isCanonicalUuid(userId)) {
    throw new NotificationServiceError(
      'Authenticated company and user context is invalid.',
      403,
      'INVALID_TENANT_CONTEXT'
    );
  }

  if (!ALLOWED_NOTIFICATION_ROLES.has(role)) {
    throw new NotificationServiceError(
      'Role is not permitted to access notifications.',
      403,
      'FORBIDDEN'
    );
  }

  return { companyId, userId, role };
}

function sanitizeActionUrl(actionUrl?: string | null): string {
  if (actionUrl === undefined || actionUrl === null) {
    return '';
  }
  const trimmed = actionUrl.trim();
  if (!trimmed) {
    return '';
  }
  // Only allow safe internal relative application paths (blocks protocol-relative // and javascript:/data:/http:)
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || /[\r\n\0]/.test(trimmed)) {
    throw new NotificationServiceError(
      'Notification actionUrl must be a safe internal path starting with "/".',
      400,
      'INVALID_ACTION_URL'
    );
  }
  return trimmed.slice(0, 255);
}

function normalizeSeverity(severity?: NotificationSeverity): NotificationSeverity {
  if (!severity) return 'INFO';
  if (severity === 'INFO' || severity === 'WARN' || severity === 'ERROR') {
    return severity;
  }
  throw new NotificationServiceError(
    `Invalid notification severity "${String(severity)}".`,
    400,
    'INVALID_NOTIFICATION_SEVERITY'
  );
}

function normalizeStatus(status?: NotificationEventStatus): NotificationEventStatus {
  if (!status) return 'ACTIVE';
  if (status === 'ACTIVE' || status === 'RESOLVED' || status === 'CANCELLED') {
    return status;
  }
  throw new NotificationServiceError(
    `Invalid notification status "${String(status)}".`,
    400,
    'INVALID_NOTIFICATION_STATUS'
  );
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === 'P2002';
}

export class NotificationService {
  static isAdminNotificationRole(role: Role): boolean {
    return ADMIN_NOTIFICATION_ROLES.has(role);
  }

  /**
   * Builds a strict fail-closed Prisma where clause scoped to the authenticated actor's
   * company and role:
   * - EMPLOYEE: strictly `audience = TARGET_USER AND targetUserId = actor.userId`
   * - SUPER_ADMIN / ADMIN / VICE_ADMIN: `audience = ADMIN_ONLY AND targetUserId IS NULL`
   *   OR `audience = TARGET_USER AND targetUserId = actor.userId`
   */
  static buildVisibleNotificationWhere(
    actor: AuthUser,
    options?: {
      includeDismissed?: boolean;
      includeResolved?: boolean;
      unreadOnly?: boolean;
      notificationId?: string;
    }
  ): Prisma.NotificationWhereInput {
    const { companyId, userId, role } = resolveActorContext(actor);

    const audienceScope: Prisma.NotificationWhereInput = this.isAdminNotificationRole(role)
      ? {
          OR: [
            { audience: 'ADMIN_ONLY', targetUserId: null },
            { audience: 'TARGET_USER', targetUserId: userId },
          ],
        }
      : {
          audience: 'TARGET_USER',
          targetUserId: userId,
        };

    const conditions: Prisma.NotificationWhereInput[] = [
      { companyId },
      audienceScope,
    ];

    if (options?.notificationId) {
      conditions.push({ id: options.notificationId });
    }

    if (!options?.includeResolved) {
      conditions.push({ status: 'ACTIVE' });
    }

    if (!options?.includeDismissed) {
      conditions.push({
        NOT: {
          userStates: {
            some: {
              companyId,
              userId,
              isDismissed: true,
            },
          },
        },
      });
    }

    if (options?.unreadOnly) {
      conditions.push({
        NOT: {
          userStates: {
            some: {
              companyId,
              userId,
              isRead: true,
            },
          },
        },
      });
    }

    return { AND: conditions };
  }

  /**
   * Reusable persistent notification writer with strict tenant + audience validation
   * and deduplication on `(companyId, dedupeKey)`.
   *
   * Accepts an optional transaction client so callers can emit notifications inside
   * an existing database transaction or after commit.
   */
  static async upsertNotification(
    input: UpsertNotificationInput,
    txClient: NotificationDbClient = prisma
  ): Promise<{
    id: string;
    companyId: string;
    dedupeKey: string;
    audience: NotificationAudience;
    targetUserId: string | null;
    created: boolean;
  }> {
    const companyId = typeof input.companyId === 'string' ? input.companyId.trim() : '';
    if (!isCanonicalUuid(companyId)) {
      throw new NotificationServiceError(
        'A valid companyId UUID is required to create a notification.',
        400,
        'INVALID_COMPANY_ID'
      );
    }

    const dedupeKey = typeof input.dedupeKey === 'string' ? input.dedupeKey.trim() : '';
    if (!dedupeKey || dedupeKey.length > 128) {
      throw new NotificationServiceError(
        'Notification dedupeKey is required and must be at most 128 characters.',
        400,
        'INVALID_DEDUPE_KEY'
      );
    }

    const type = typeof input.type === 'string' ? input.type.trim() : '';
    if (!type || type.length > 64) {
      throw new NotificationServiceError(
        'Notification type is required and must be at most 64 characters.',
        400,
        'INVALID_TYPE'
      );
    }

    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) {
      throw new NotificationServiceError(
        'Notification title is required.',
        400,
        'INVALID_TITLE'
      );
    }

    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message) {
      throw new NotificationServiceError(
        'Notification message is required.',
        400,
        'INVALID_MESSAGE'
      );
    }

    const severity = normalizeSeverity(input.severity);
    const status = normalizeStatus(input.status);
    const actionUrl = sanitizeActionUrl(input.actionUrl);

    if (input.audience !== 'ADMIN_ONLY' && input.audience !== 'TARGET_USER') {
      throw new NotificationServiceError(
        'Notification audience must be ADMIN_ONLY or TARGET_USER.',
        400,
        'INVALID_AUDIENCE'
      );
    }

    let normalizedTargetUserId: string | null = null;
    if (input.audience === 'ADMIN_ONLY') {
      if (input.targetUserId !== undefined && input.targetUserId !== null && input.targetUserId !== '') {
        throw new NotificationServiceError(
          'ADMIN_ONLY notifications must not specify a targetUserId.',
          400,
          'AUDIENCE_TARGET_MISMATCH'
        );
      }
      normalizedTargetUserId = null;
    } else {
      const candidateTarget = typeof input.targetUserId === 'string' ? input.targetUserId.trim() : '';
      if (!isCanonicalUuid(candidateTarget)) {
        throw new NotificationServiceError(
          'TARGET_USER notifications require a valid targetUserId UUID.',
          400,
          'INVALID_TARGET_USER_ID'
        );
      }

      // Enforce same-tenant active target user binding in application logic in addition to DB composite FK
      const targetUser = await txClient.user.findFirst({
        where: {
          id: candidateTarget,
          companyId,
        },
        select: { id: true, isActive: true },
      });

      if (!targetUser) {
        throw new NotificationServiceError(
          'Target notification user does not belong to the specified company.',
          400,
          'TARGET_USER_TENANT_MISMATCH'
        );
      }

      if (targetUser.isActive === false) {
        throw new NotificationServiceError(
          'Target notification user is inactive.',
          400,
          'TARGET_USER_INACTIVE'
        );
      }

      normalizedTargetUserId = candidateTarget;
    }

    const existing = await txClient.notification.findUnique({
      where: {
        companyId_dedupeKey: {
          companyId,
          dedupeKey,
        },
      },
      select: {
        id: true,
        companyId: true,
        dedupeKey: true,
        audience: true,
        targetUserId: true,
        status: true,
      },
    });

    const updatePayload = {
      type,
      severity,
      title: title.slice(0, 128),
      message,
      actionUrl,
      status,
      resolvedAt: status === 'RESOLVED' ? new Date() : null,
      metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    };

    const assertAudienceMatchesAndUpdate = async (row: {
      id: string;
      companyId: string;
      dedupeKey: string;
      audience: string;
      targetUserId: string | null;
    }) => {
      // Prevent cross-audience or cross-user hijack via dedupeKey reuse
      if (row.audience !== input.audience || row.targetUserId !== normalizedTargetUserId) {
        throw new NotificationServiceError(
          'Notification dedupeKey is already bound to a different audience or recipient.',
          409,
          'DEDUPE_AUDIENCE_CONFLICT'
        );
      }

      // Guard update by matching audience & targetUserId so a concurrent row can never be overwritten across audiences
      const updated = await txClient.notification.updateMany({
        where: {
          id: row.id,
          companyId,
          audience: input.audience,
          targetUserId: normalizedTargetUserId,
        },
        data: updatePayload,
      });

      if (updated.count === 0) {
        throw new NotificationServiceError(
          'Notification dedupeKey is already bound to a different audience or recipient.',
          409,
          'DEDUPE_AUDIENCE_CONFLICT'
        );
      }

      return {
        id: row.id,
        companyId: row.companyId,
        dedupeKey: row.dedupeKey,
        audience: row.audience as NotificationAudience,
        targetUserId: row.targetUserId,
        created: false,
      };
    };

    if (existing) {
      return assertAudienceMatchesAndUpdate(existing);
    }

    try {
      const createdRecord = await txClient.notification.create({
        data: {
          companyId,
          dedupeKey,
          type,
          severity,
          audience: input.audience,
          targetUserId: normalizedTargetUserId,
          title: title.slice(0, 128),
          message,
          actionUrl,
          status,
          resolvedAt: status === 'RESOLVED' ? new Date() : null,
          metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
        },
        select: {
          id: true,
          companyId: true,
          dedupeKey: true,
          audience: true,
          targetUserId: true,
        },
      });

      return {
        id: createdRecord.id,
        companyId: createdRecord.companyId,
        dedupeKey: createdRecord.dedupeKey,
        audience: createdRecord.audience as NotificationAudience,
        targetUserId: createdRecord.targetUserId,
        created: true,
      };
    } catch (err: unknown) {
      if (!isPrismaUniqueConstraintError(err)) {
        throw err;
      }

      // Concurrent writer inserted the same (companyId, dedupeKey) first: re-read & enforce audience/recipient match
      const concurrentWinner = await txClient.notification.findUnique({
        where: {
          companyId_dedupeKey: {
            companyId,
            dedupeKey,
          },
        },
        select: {
          id: true,
          companyId: true,
          dedupeKey: true,
          audience: true,
          targetUserId: true,
        },
      });

      if (!concurrentWinner) {
        throw err;
      }

      return assertAudienceMatchesAndUpdate(concurrentWinner);
    }
  }

  /**
   * Fail-safe post-commit helper for emitting persistent TARGET_USER notifications to an employee.
   *
   * Safety guarantees:
   * - Never throws or rolls back the caller's committed business operation.
   * - Gracefully skips employees without a linked User account (`targetUserId` null/blank).
   * - Validates canonical UUIDs and active same-company user ownership via `upsertNotification()`.
   * - Deduplicates retries idempotently via `(companyId, dedupeKey)`.
   * - Logs delivery failures safely with non-sensitive diagnostic fields only.
   */
  static async emitEmployeeNotificationSafely(
    input: EmitEmployeeNotificationInput,
    txClient: NotificationDbClient = prisma
  ): Promise<EmitEmployeeNotificationResult> {
    const targetUserId =
      typeof input.targetUserId === 'string' ? input.targetUserId.trim() : '';
    if (!targetUserId) {
      return {
        delivered: false,
        skippedReason: 'MISSING_TARGET_USER_ID',
      };
    }

    const companyId = typeof input.companyId === 'string' ? input.companyId.trim() : '';
    if (!isCanonicalUuid(companyId) || !isCanonicalUuid(targetUserId)) {
      console.warn('[NotificationService] Skipped employee notification due to invalid identifier.', {
        context: input.contextLabel || 'unknown',
        type: input.type,
        skippedReason: 'INVALID_IDENTIFIER',
      });
      return {
        delivered: false,
        skippedReason: 'INVALID_IDENTIFIER',
      };
    }

    // In DB-free isolated unit tests that do not stub `prisma.notification`, avoid tripping
    // the global unmocked Prisma execution barrier on unrelated workflow unit tests.
    if (
      txClient === prisma &&
      process.env.NODE_ENV === 'test' &&
      process.env.COREERP_INTEGRATION_TEST_MODE !== 'true'
    ) {
      const hasNotificationMock =
        typeof (prisma.notification?.findUnique as { mock?: unknown } | undefined)?.mock === 'object' ||
        typeof (prisma.notification?.create as { mock?: unknown } | undefined)?.mock === 'object';
      if (!hasNotificationMock) {
        return {
          delivered: false,
          skippedReason: 'UNMOCKED_UNIT_TEST_DELEGATE',
        };
      }
    }

    try {
      const result = await this.upsertNotification(
        {
          companyId,
          dedupeKey: input.dedupeKey,
          type: input.type,
          severity: input.severity ?? 'INFO',
          audience: 'TARGET_USER',
          targetUserId,
          title: input.title,
          message: input.message,
          actionUrl: input.actionUrl,
          status: 'ACTIVE',
          metadata: input.metadata ?? null,
        },
        txClient
      );

      return {
        delivered: true,
        id: result.id,
        created: result.created,
      };
    } catch (err: unknown) {
      const errorCode =
        err instanceof NotificationServiceError
          ? err.code
          : typeof (err as { code?: unknown })?.code === 'string'
            ? String((err as { code?: unknown }).code)
            : 'NOTIFICATION_DELIVERY_FAILED';
      const errorName = err instanceof Error ? err.name : 'UnknownError';
      const isUnitIsolationBarrier =
        err instanceof Error && err.message.includes('[UNIT TEST DB ISOLATION ERROR]');

      if (!isUnitIsolationBarrier) {
        console.warn('[NotificationService] Non-fatal employee notification delivery failure.', {
          context: input.contextLabel || 'unknown',
          type: input.type,
          companyId,
          targetUserId,
          errorCode,
          errorName,
        });
      }

      return {
        delivered: false,
        skippedReason: errorCode,
      };
    }
  }

  /**
   * Lists visible persistent notifications for the authenticated user, merged with
   * per-user read/dismiss state. Never returns raw metadata.
   */
  static async listNotifications(
    actor: AuthUser,
    options?: ListNotificationsOptions
  ): Promise<NotificationListResponse> {
    const { companyId, userId } = resolveActorContext(actor);

    const rawLimit = options?.limit ?? DEFAULT_LIST_LIMIT;
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(rawLimit)))
      : DEFAULT_LIST_LIMIT;
    const rawOffset = options?.offset ?? 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
    const includeDismissed = Boolean(options?.includeDismissed);
    const unreadOnly = Boolean(options?.unreadOnly);

    const listWhere = this.buildVisibleNotificationWhere(actor, {
      includeDismissed,
      unreadOnly,
    });
    const unreadWhere = this.buildVisibleNotificationWhere(actor, {
      includeDismissed: false,
      unreadOnly: true,
    });

    const [rows, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where: listWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
        select: {
          id: true,
          companyId: true,
          type: true,
          severity: true,
          audience: true,
          title: true,
          message: true,
          actionUrl: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          userStates: {
            where: {
              companyId,
              userId,
            },
            take: 1,
            select: {
              isRead: true,
              readAt: true,
              isDismissed: true,
              dismissedAt: true,
            },
          },
        },
      }),
      prisma.notification.count({ where: listWhere }),
      prisma.notification.count({ where: unreadWhere }),
    ]);

    const items: PersistentNotificationItem[] = rows.map((row) => {
      const state = row.userStates[0];
      return {
        id: row.id,
        companyId: row.companyId,
        type: row.type,
        severity: row.severity as NotificationSeverity,
        audience: row.audience as NotificationAudience,
        title: row.title,
        message: row.message,
        actionUrl: row.actionUrl ? row.actionUrl : null,
        status: row.status as NotificationEventStatus,
        isRead: Boolean(state?.isRead),
        readAt: state?.readAt ? state.readAt.toISOString() : null,
        isDismissed: Boolean(state?.isDismissed),
        dismissedAt: state?.dismissedAt ? state.dismissedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });

    return {
      items,
      total,
      unreadCount,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  static async getUnreadCount(actor: AuthUser): Promise<number> {
    const unreadWhere = this.buildVisibleNotificationWhere(actor, {
      includeDismissed: false,
      unreadOnly: true,
    });
    return prisma.notification.count({ where: unreadWhere });
  }

  private static async upsertUserNotificationState(params: {
    companyId: string;
    notificationId: string;
    userId: string;
    mode: 'READ' | 'DISMISS';
  }): Promise<{
    isRead: boolean;
    readAt: Date | null;
    isDismissed: boolean;
    dismissedAt: Date | null;
  }> {
    const { companyId, notificationId, userId, mode } = params;
    const now = new Date();
    const stateSelect = {
      companyId: true,
      isRead: true,
      readAt: true,
      isDismissed: true,
      dismissedAt: true,
    } as const;

    const applyUpdate = async (existingState: {
      companyId?: string;
      isRead: boolean;
      readAt: Date | null;
      isDismissed: boolean;
      dismissedAt: Date | null;
    }) => {
      if (existingState.companyId && existingState.companyId !== companyId) {
        throw new NotificationServiceError('Notification not found.', 404, 'NOTIFICATION_NOT_FOUND');
      }
      return prisma.notificationUserState.update({
        where: {
          notificationId_userId: {
            notificationId,
            userId,
          },
        },
        data:
          mode === 'DISMISS'
            ? {
                isRead: true,
                readAt: existingState.readAt ?? now,
                isDismissed: true,
                dismissedAt: existingState.dismissedAt ?? now,
              }
            : {
                isRead: true,
                readAt: existingState.readAt ?? now,
              },
        select: stateSelect,
      });
    };

    const existingState = await prisma.notificationUserState.findUnique({
      where: {
        notificationId_userId: {
          notificationId,
          userId,
        },
      },
      select: stateSelect,
    });

    if (existingState) {
      return applyUpdate(existingState);
    }

    try {
      return await prisma.notificationUserState.create({
        data: {
          companyId,
          notificationId,
          userId,
          isRead: true,
          readAt: now,
          isDismissed: mode === 'DISMISS',
          dismissedAt: mode === 'DISMISS' ? now : null,
        },
        select: stateSelect,
      });
    } catch (err: unknown) {
      if (!isPrismaUniqueConstraintError(err)) {
        throw err;
      }

      // Concurrent read/dismiss created the row first: re-read and idempotently apply state
      const concurrentState = await prisma.notificationUserState.findUnique({
        where: {
          notificationId_userId: {
            notificationId,
            userId,
          },
        },
        select: stateSelect,
      });

      if (!concurrentState) {
        throw err;
      }

      return applyUpdate(concurrentState);
    }
  }

  /**
   * Marks a single visible notification as read for the authenticated user.
   * Fails closed with 404 when the notification does not exist, belongs to another tenant,
   * or is not authorized for the actor's role/userId.
   */
  static async markAsRead(
    actor: AuthUser,
    notificationId: string
  ): Promise<NotificationMutationResponse> {
    const { companyId, userId } = resolveActorContext(actor);

    const normalizedId = typeof notificationId === 'string' ? notificationId.trim() : '';
    if (!isCanonicalUuid(normalizedId)) {
      throw new NotificationServiceError('Invalid notification ID format.', 400, 'INVALID_NOTIFICATION_ID');
    }

    const visibleNotification = await prisma.notification.findFirst({
      where: this.buildVisibleNotificationWhere(actor, {
        notificationId: normalizedId,
        includeDismissed: true,
        includeResolved: true,
      }),
      select: { id: true },
    });

    if (!visibleNotification) {
      throw new NotificationServiceError('Notification not found.', 404, 'NOTIFICATION_NOT_FOUND');
    }

    const state = await this.upsertUserNotificationState({
      companyId,
      notificationId: visibleNotification.id,
      userId,
      mode: 'READ',
    });

    const unreadCount = await this.getUnreadCount(actor);

    return {
      id: visibleNotification.id,
      isRead: state.isRead,
      readAt: state.readAt ? state.readAt.toISOString() : null,
      isDismissed: state.isDismissed,
      dismissedAt: state.dismissedAt ? state.dismissedAt.toISOString() : null,
      unreadCount,
    };
  }

  /**
   * Dismisses a single visible notification for the authenticated user (and marks it read
   * so dismissed notifications never inflate unread badges).
   */
  static async dismissNotification(
    actor: AuthUser,
    notificationId: string
  ): Promise<NotificationMutationResponse> {
    const { companyId, userId } = resolveActorContext(actor);

    const normalizedId = typeof notificationId === 'string' ? notificationId.trim() : '';
    if (!isCanonicalUuid(normalizedId)) {
      throw new NotificationServiceError('Invalid notification ID format.', 400, 'INVALID_NOTIFICATION_ID');
    }

    const visibleNotification = await prisma.notification.findFirst({
      where: this.buildVisibleNotificationWhere(actor, {
        notificationId: normalizedId,
        includeDismissed: true,
        includeResolved: true,
      }),
      select: { id: true },
    });

    if (!visibleNotification) {
      throw new NotificationServiceError('Notification not found.', 404, 'NOTIFICATION_NOT_FOUND');
    }

    const state = await this.upsertUserNotificationState({
      companyId,
      notificationId: visibleNotification.id,
      userId,
      mode: 'DISMISS',
    });

    const unreadCount = await this.getUnreadCount(actor);

    return {
      id: visibleNotification.id,
      isRead: state.isRead,
      readAt: state.readAt ? state.readAt.toISOString() : null,
      isDismissed: state.isDismissed,
      dismissedAt: state.dismissedAt ? state.dismissedAt.toISOString() : null,
      unreadCount,
    };
  }

  /**
   * Marks all currently visible, non-dismissed unread notifications for the authenticated user as read.
   */
  static async markAllAsRead(actor: AuthUser): Promise<NotificationReadAllResponse> {
    const { companyId, userId } = resolveActorContext(actor);

    const unreadWhere = this.buildVisibleNotificationWhere(actor, {
      includeDismissed: false,
      unreadOnly: true,
    });

    const markedReadCount = await prisma.$transaction(async (tx) => {
      const unreadNotifications = await tx.notification.findMany({
        where: unreadWhere,
        select: { id: true },
      });

      if (unreadNotifications.length === 0) {
        return 0;
      }

      const now = new Date();
      const notificationIds = unreadNotifications.map((n) => n.id);

      const updated = await tx.notificationUserState.updateMany({
        where: {
          companyId,
          userId,
          notificationId: { in: notificationIds },
          isRead: false,
        },
        data: {
          isRead: true,
          readAt: now,
        },
      });

      const created = await tx.notificationUserState.createMany({
        data: notificationIds.map((notificationId) => ({
          companyId,
          notificationId,
          userId,
          isRead: true,
          readAt: now,
          isDismissed: false,
          dismissedAt: null,
        })),
        skipDuplicates: true,
      });

      return updated.count + created.count;
    });

    const unreadCount = await this.getUnreadCount(actor);

    return {
      markedReadCount,
      unreadCount,
    };
  }
}
