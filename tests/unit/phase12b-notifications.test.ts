import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService, SESSION_COOKIE_NAME } from '../../src/server/services/auth.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { NotificationService, NotificationServiceError } from '../../src/server/services/notification.service.js';
import { AuthUser, NotificationAudience, Role } from '../../src/shared/types.js';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';

const ADMIN_A_ID = '33333333-3333-4333-8333-333333333333';
const VICE_ADMIN_A_ID = '44444444-4444-4444-8444-444444444444';
const EMPLOYEE_A1_ID = '55555555-5555-4555-8555-555555555555';
const EMPLOYEE_A2_ID = '66666666-6666-4666-8666-666666666666';
const ADMIN_B_ID = '77777777-7777-4777-8777-777777777777';
const EMPLOYEE_B1_ID = '88888888-8888-4888-8888-888888888888';

function makeActor(id: string, companyId: string, role: Role, isPreview = false): AuthUser {
  return {
    id,
    userId: id,
    companyId,
    email: `${role.toLowerCase()}-${id.slice(0, 4)}@coreerp.test`,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
    isPreview,
  };
}

const ADMIN_A = makeActor(ADMIN_A_ID, COMPANY_A_ID, 'ADMIN');
const SUPER_ADMIN_A = makeActor(ADMIN_A_ID, COMPANY_A_ID, 'SUPER_ADMIN');
const VICE_ADMIN_A = makeActor(VICE_ADMIN_A_ID, COMPANY_A_ID, 'VICE_ADMIN');
const EMPLOYEE_A1 = makeActor(EMPLOYEE_A1_ID, COMPANY_A_ID, 'EMPLOYEE');
const EMPLOYEE_A2 = makeActor(EMPLOYEE_A2_ID, COMPANY_A_ID, 'EMPLOYEE');
const ADMIN_B = makeActor(ADMIN_B_ID, COMPANY_B_ID, 'ADMIN');
const EMPLOYEE_B1 = makeActor(EMPLOYEE_B1_ID, COMPANY_B_ID, 'EMPLOYEE');
const PREVIEW_ADMIN = makeActor(ADMIN_A_ID, COMPANY_A_ID, 'ADMIN', true);

interface InMemoryNotificationRow {
  id: string;
  companyId: string;
  dedupeKey: string;
  type: string;
  severity: string;
  audience: NotificationAudience;
  targetUserId: string | null;
  title: string;
  message: string;
  actionUrl: string | null;
  status: string;
  resolvedAt: Date | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

interface InMemoryUserStateRow {
  id: string;
  companyId: string;
  notificationId: string;
  userId: string;
  isRead: boolean;
  readAt: Date | null;
  isDismissed: boolean;
  dismissedAt: Date | null;
}

function matchesWhere(
  row: InMemoryNotificationRow,
  states: InMemoryUserStateRow[],
  where: Record<string, any> | undefined
): boolean {
  if (!where) return true;
  if (Array.isArray(where.AND)) {
    return where.AND.every((cond) => matchesWhere(row, states, cond));
  }
  if (Array.isArray(where.OR)) {
    return where.OR.some((cond) => matchesWhere(row, states, cond));
  }
  if (where.NOT) {
    return !matchesWhere(row, states, where.NOT);
  }
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.companyId !== undefined && row.companyId !== where.companyId) return false;
  if (where.audience !== undefined && row.audience !== where.audience) return false;
  if (where.targetUserId !== undefined && row.targetUserId !== where.targetUserId) return false;
  if (where.status !== undefined && row.status !== where.status) return false;
  if (where.userStates?.some) {
    const cond = where.userStates.some;
    const matched = states.some((st) => {
      if (st.notificationId !== row.id) return false;
      if (cond.companyId !== undefined && st.companyId !== cond.companyId) return false;
      if (cond.userId !== undefined && st.userId !== cond.userId) return false;
      if (cond.isRead !== undefined && st.isRead !== cond.isRead) return false;
      if (cond.isDismissed !== undefined && st.isDismissed !== cond.isDismissed) return false;
      return true;
    });
    if (!matched) return false;
  }
  return true;
}

function installInMemoryNotificationPrismaMocks() {
  const users: Array<{ id: string; companyId: string; isActive: boolean }> = [
    { id: ADMIN_A_ID, companyId: COMPANY_A_ID, isActive: true },
    { id: VICE_ADMIN_A_ID, companyId: COMPANY_A_ID, isActive: true },
    { id: EMPLOYEE_A1_ID, companyId: COMPANY_A_ID, isActive: true },
    { id: EMPLOYEE_A2_ID, companyId: COMPANY_A_ID, isActive: true },
    { id: ADMIN_B_ID, companyId: COMPANY_B_ID, isActive: true },
    { id: EMPLOYEE_B1_ID, companyId: COMPANY_B_ID, isActive: true },
  ];
  const notifications: InMemoryNotificationRow[] = [];
  const states: InMemoryUserStateRow[] = [];
  let seq = 0;

  const userFindFirst = vi
    .spyOn(prisma.user, 'findFirst')
    .mockImplementation((async (args: any) => {
      const found = users.find(
        (u) =>
          (args?.where?.id === undefined || u.id === args.where.id) &&
          (args?.where?.companyId === undefined || u.companyId === args.where.companyId) &&
          (args?.where?.isActive === undefined || u.isActive === args.where.isActive)
      );
      return found ?? null;
    }) as any);

  const notifFindUnique = vi
    .spyOn(prisma.notification, 'findUnique')
    .mockImplementation((async (args: any) => {
      const key = args?.where?.companyId_dedupeKey;
      if (key) {
        const found = notifications.find(
          (n) => n.companyId === key.companyId && n.dedupeKey === key.dedupeKey
        );
        return found ?? null;
      }
      return null;
    }) as any);

  const notifCreate = vi
    .spyOn(prisma.notification, 'create')
    .mockImplementation((async (args: any) => {
      const duplicate = notifications.find(
        (n) => n.companyId === args.data.companyId && n.dedupeKey === args.data.dedupeKey
      );
      if (duplicate) {
        const err = new Error('Unique constraint failed on (companyId, dedupeKey)') as Error & {
          code: string;
        };
        err.code = 'P2002';
        throw err;
      }
      const now = new Date(Date.now() + ++seq * 1000);
      const created: InMemoryNotificationRow = {
        id: crypto.randomUUID(),
        companyId: args.data.companyId,
        dedupeKey: args.data.dedupeKey,
        type: args.data.type,
        severity: args.data.severity ?? 'INFO',
        audience: args.data.audience ?? 'ADMIN_ONLY',
        targetUserId: args.data.targetUserId ?? null,
        title: args.data.title,
        message: args.data.message,
        actionUrl: args.data.actionUrl ?? '',
        status: args.data.status ?? 'ACTIVE',
        resolvedAt: args.data.resolvedAt ?? null,
        metadata: args.data.metadata ?? null,
        createdAt: now,
        updatedAt: now,
      };
      notifications.push(created);
      return created;
    }) as any);

  const notifUpdateMany = vi
    .spyOn(prisma.notification, 'updateMany')
    .mockImplementation((async (args: any) => {
      let count = 0;
      const now = new Date(Date.now() + ++seq * 1000);
      for (const n of notifications) {
        if (
          (args.where?.id === undefined || n.id === args.where.id) &&
          (args.where?.companyId === undefined || n.companyId === args.where.companyId) &&
          (args.where?.audience === undefined || n.audience === args.where.audience) &&
          (args.where?.targetUserId === undefined || n.targetUserId === args.where.targetUserId)
        ) {
          Object.assign(n, args.data, { updatedAt: now });
          count += 1;
        }
      }
      return { count };
    }) as any);

  const notifFindMany = vi
    .spyOn(prisma.notification, 'findMany')
    .mockImplementation((async (args: any) => {
      const filtered = notifications
        .filter((n) => matchesWhere(n, states, args?.where))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      const sliced = filtered.slice(skip, skip + take);

      return sliced.map((n) => {
        const stateWhere = args?.select?.userStates?.where;
        const userStates = stateWhere
          ? states.filter(
              (s) =>
                s.notificationId === n.id &&
                s.companyId === stateWhere.companyId &&
                s.userId === stateWhere.userId
            )
          : [];
        return { ...n, userStates };
      });
    }) as any);

  const notifFindFirst = vi
    .spyOn(prisma.notification, 'findFirst')
    .mockImplementation((async (args: any) => {
      const found = notifications.find((n) => matchesWhere(n, states, args?.where));
      return found ?? null;
    }) as any);

  const notifCount = vi
    .spyOn(prisma.notification, 'count')
    .mockImplementation((async (args: any) => {
      return notifications.filter((n) => matchesWhere(n, states, args?.where)).length;
    }) as any);

  const stateFindUnique = vi
    .spyOn(prisma.notificationUserState, 'findUnique')
    .mockImplementation((async (args: any) => {
      const key = args?.where?.notificationId_userId;
      if (!key) return null;
      const found = states.find(
        (s) => s.notificationId === key.notificationId && s.userId === key.userId
      );
      return found ?? null;
    }) as any);

  const stateCreate = vi
    .spyOn(prisma.notificationUserState, 'create')
    .mockImplementation((async (args: any) => {
      const duplicate = states.find(
        (s) => s.notificationId === args.data.notificationId && s.userId === args.data.userId
      );
      if (duplicate) {
        const err = new Error('Unique constraint failed on (notificationId, userId)') as Error & {
          code: string;
        };
        err.code = 'P2002';
        throw err;
      }
      const created: InMemoryUserStateRow = {
        id: crypto.randomUUID(),
        companyId: args.data.companyId,
        notificationId: args.data.notificationId,
        userId: args.data.userId,
        isRead: Boolean(args.data.isRead),
        readAt: args.data.readAt ?? null,
        isDismissed: Boolean(args.data.isDismissed),
        dismissedAt: args.data.dismissedAt ?? null,
      };
      states.push(created);
      return created;
    }) as any);

  const stateUpdate = vi
    .spyOn(prisma.notificationUserState, 'update')
    .mockImplementation((async (args: any) => {
      const key = args.where?.notificationId_userId;
      const existing = key
        ? states.find(
            (s) => s.notificationId === key.notificationId && s.userId === key.userId
          )
        : states.find((s) => s.id === args.where?.id);
      if (!existing) {
        throw new Error('NotificationUserState not found');
      }
      Object.assign(existing, args.data);
      return existing;
    }) as any);

  const stateUpdateMany = vi
    .spyOn(prisma.notificationUserState, 'updateMany')
    .mockImplementation((async (args: any) => {
      let count = 0;
      const idSet = new Set<string>(args?.where?.notificationId?.in ?? []);
      for (const st of states) {
        if (
          st.companyId === args.where.companyId &&
          st.userId === args.where.userId &&
          idSet.has(st.notificationId) &&
          (args.where.isRead === undefined || st.isRead === args.where.isRead)
        ) {
          Object.assign(st, args.data);
          count += 1;
        }
      }
      return { count };
    }) as any);

  const stateCreateMany = vi
    .spyOn(prisma.notificationUserState, 'createMany')
    .mockImplementation((async (args: any) => {
      let count = 0;
      for (const row of args.data ?? []) {
        const exists = states.some(
          (s) => s.notificationId === row.notificationId && s.userId === row.userId
        );
        if (exists && args.skipDuplicates) continue;
        states.push({
          id: crypto.randomUUID(),
          companyId: row.companyId,
          notificationId: row.notificationId,
          userId: row.userId,
          isRead: Boolean(row.isRead),
          readAt: row.readAt ?? null,
          isDismissed: Boolean(row.isDismissed),
          dismissedAt: row.dismissedAt ?? null,
        });
        count += 1;
      }
      return { count };
    }) as any);

  const txSpy = vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => {
    if (typeof fn === 'function') {
      return fn({
        notification: prisma.notification,
        notificationUserState: prisma.notificationUserState,
        user: prisma.user,
      });
    }
    return Promise.all(fn);
  });

  return {
    users,
    notifications,
    states,
    notifFindUnique,
    notifCreate,
    stateFindUnique,
    spies: [
      userFindFirst,
      notifFindUnique,
      notifCreate,
      notifUpdateMany,
      notifFindMany,
      notifFindFirst,
      notifCount,
      stateFindUnique,
      stateCreate,
      stateUpdate,
      stateUpdateMany,
      stateCreateMany,
      txSpy,
    ],
  };
}

describe('Phase 12B Batch 1 — Unified Persistent In-App Notifications (Security, Persistence & HTTP)', () => {
  let store: ReturnType<typeof installInMemoryNotificationPrismaMocks>;

  beforeEach(() => {
    vi.restoreAllMocks();
    store = installInMemoryNotificationPrismaMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1-4. Enforces strict role & recipient visibility across EMPLOYEE, ADMIN, VICE_ADMIN, and SUPER_ADMIN', async () => {
    const adminNotif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAYROLL_MONTH_END_REMINDER:2026-12',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Month-End Payroll Reminder',
      message: 'December payroll period requires review and posting.',
      actionUrl: '/payroll',
      metadata: { internalSecretNote: 'must-not-leak' },
    });

    const emp1Notif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: `EMP_WELCOME:${EMPLOYEE_A1_ID}`,
      type: 'EMPLOYEE_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Employee A1 Personal Notice',
      message: 'Your payslip summary is ready.',
      actionUrl: '/self-service',
      metadata: { netPay: 99999 },
    });

    const emp2Notif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: `EMP_WELCOME:${EMPLOYEE_A2_ID}`,
      type: 'EMPLOYEE_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A2_ID,
      title: 'Employee A2 Private Notice',
      message: 'Confidential salary update for A2.',
      actionUrl: '/self-service',
    });

    const adminPersonalNotif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: `ADMIN_PERSONAL:${ADMIN_A_ID}`,
      type: 'ADMIN_PERSONAL_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: ADMIN_A_ID,
      title: 'Admin Personal Notice',
      message: 'Direct notice for Admin A.',
      actionUrl: '/payroll',
    });

    // Employee A1 sees ONLY their own TARGET_USER notification
    const emp1Feed = await NotificationService.listNotifications(EMPLOYEE_A1);
    expect(emp1Feed.items.map((i) => i.id)).toEqual([emp1Notif.id]);
    expect(emp1Feed.unreadCount).toBe(1);
    // Must never leak raw metadata
    expect((emp1Feed.items[0] as unknown as Record<string, unknown>).metadata).toBeUndefined();

    // Employee A2 sees ONLY their own TARGET_USER notification
    const emp2Feed = await NotificationService.listNotifications(EMPLOYEE_A2);
    expect(emp2Feed.items.map((i) => i.id)).toEqual([emp2Notif.id]);

    // Admin A sees ADMIN_ONLY + their own TARGET_USER, NEVER Employee A1/A2's TARGET_USER
    const adminAFeed = await NotificationService.listNotifications(ADMIN_A);
    expect(adminAFeed.items.map((i) => i.id).sort()).toEqual(
      [adminNotif.id, adminPersonalNotif.id].sort()
    );
    expect(adminAFeed.unreadCount).toBe(2);

    // SUPER_ADMIN with ADMIN_A_ID sees same ADMIN_ONLY + own TARGET_USER
    const superAdminFeed = await NotificationService.listNotifications(SUPER_ADMIN_A);
    expect(superAdminFeed.items.map((i) => i.id).sort()).toEqual(
      [adminNotif.id, adminPersonalNotif.id].sort()
    );

    // VICE_ADMIN sees ADMIN_ONLY, NOT Admin A's personal TARGET_USER or employees' TARGET_USER
    const viceAdminFeed = await NotificationService.listNotifications(VICE_ADMIN_A);
    expect(viceAdminFeed.items.map((i) => i.id)).toEqual([adminNotif.id]);
  });

  it('2-3 & 5. Blocks unauthorized read/dismiss of other users, ADMIN_ONLY, and cross-company notifications', async () => {
    const adminNotif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'ADMIN_ALERT_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Admin Only Alert',
      message: 'Admins only.',
      actionUrl: '/payroll',
    });

    const emp1Notif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'EMP1_PRIVATE',
      type: 'EMPLOYEE_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Emp 1 Private',
      message: 'Private to Emp 1.',
    });

    // Employee A2 cannot mark/dismiss Employee A1's notification
    await expect(NotificationService.markAsRead(EMPLOYEE_A2, emp1Notif.id)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });
    await expect(
      NotificationService.dismissNotification(EMPLOYEE_A2, emp1Notif.id)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });

    // Employee A1 cannot mark/dismiss ADMIN_ONLY notification
    await expect(NotificationService.markAsRead(EMPLOYEE_A1, adminNotif.id)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });
    await expect(
      NotificationService.dismissNotification(EMPLOYEE_A1, adminNotif.id)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });

    // Company B Admin and Employee cannot see or mutate Company A notifications
    const companyBFeed = await NotificationService.listNotifications(ADMIN_B);
    expect(companyBFeed.items).toEqual([]);
    await expect(NotificationService.markAsRead(ADMIN_B, adminNotif.id)).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });
    await expect(
      NotificationService.dismissNotification(EMPLOYEE_B1, emp1Notif.id)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });

    // Cross-tenant TARGET_USER creation fails closed
    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'CROSS_TENANT_TARGET',
        type: 'EMPLOYEE_UPDATE',
        audience: 'TARGET_USER',
        targetUserId: EMPLOYEE_B1_ID,
        title: 'Invalid Cross-Tenant',
        message: 'Should be rejected.',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'TARGET_USER_TENANT_MISMATCH',
    });
  });

  it('7-8. Persists mark-as-read, dismiss, and mark-all-as-read independently per user and maintains accurate unread counts', async () => {
    const n1 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAYROLL_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Payroll Alert 1',
      message: 'First alert.',
      actionUrl: '/payroll',
    });
    const n2 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAYROLL_2',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'ERROR',
      audience: 'ADMIN_ONLY',
      title: 'Payroll Alert 2',
      message: 'Second alert.',
      actionUrl: '/payroll',
    });
    const n3 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAYROLL_3',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Payroll Alert 3',
      message: 'Third alert.',
      actionUrl: '/payroll',
    });

    // Both Admin A and Vice Admin A start with 3 unread
    expect((await NotificationService.listNotifications(ADMIN_A)).unreadCount).toBe(3);
    expect((await NotificationService.listNotifications(VICE_ADMIN_A)).unreadCount).toBe(3);

    // Admin A marks n1 read -> Admin A unread = 2, Vice Admin A still unread = 3
    const readRes = await NotificationService.markAsRead(ADMIN_A, n1.id);
    expect(readRes.isRead).toBe(true);
    expect(readRes.readAt).toBeTruthy();
    expect(readRes.unreadCount).toBe(2);
    expect((await NotificationService.listNotifications(VICE_ADMIN_A)).unreadCount).toBe(3);

    // Admin A dismisses n2 -> removed from active list, unread drops to 1
    const dismissRes = await NotificationService.dismissNotification(ADMIN_A, n2.id);
    expect(dismissRes.isDismissed).toBe(true);
    expect(dismissRes.isRead).toBe(true);
    expect(dismissRes.unreadCount).toBe(1);

    const afterDismiss = await NotificationService.listNotifications(ADMIN_A);
    expect(afterDismiss.items.map((i) => i.id).sort()).toEqual([n1.id, n3.id].sort());
    expect(afterDismiss.items.find((i) => i.id === n1.id)?.isRead).toBe(true);
    expect(afterDismiss.items.find((i) => i.id === n3.id)?.isRead).toBe(false);
    expect(afterDismiss.unreadCount).toBe(1);

    // Admin A marks all read -> unread = 0, Vice Admin A unaffected (still 3 unread)
    const readAllRes = await NotificationService.markAllAsRead(ADMIN_A);
    expect(readAllRes.markedReadCount).toBe(1);
    expect(readAllRes.unreadCount).toBe(0);

    const afterReadAll = await NotificationService.listNotifications(ADMIN_A);
    expect(afterReadAll.unreadCount).toBe(0);
    expect(afterReadAll.items.every((i) => i.isRead)).toBe(true);
    expect((await NotificationService.listNotifications(VICE_ADMIN_A)).unreadCount).toBe(3);
  });

  it('9. Deduplicates notifications by (companyId, dedupeKey) and rejects unsafe actionUrl / audience-target invariant violations', async () => {
    const first = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'DEDUPE_KEY_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Initial Title',
      message: 'Initial message.',
      actionUrl: '/payroll',
    });
    expect(first.created).toBe(true);

    const second = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'DEDUPE_KEY_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Updated Title',
      message: 'Updated message.',
      actionUrl: '/payroll',
    });
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);
    expect(store.notifications.length).toBe(1);

    // Reject audience hijack on existing dedupeKey
    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'DEDUPE_KEY_1',
        type: 'EMPLOYEE_UPDATE',
        audience: 'TARGET_USER',
        targetUserId: EMPLOYEE_A1_ID,
        title: 'Hijack Attempt',
        message: 'Should fail.',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'DEDUPE_AUDIENCE_CONFLICT' });

    // Reject ADMIN_ONLY with targetUserId
    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'BAD_ADMIN_TARGET',
        type: 'ADMIN_TEST',
        audience: 'ADMIN_ONLY',
        targetUserId: ADMIN_A_ID,
        title: 'Bad Admin Target',
        message: 'Must reject.',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'AUDIENCE_TARGET_MISMATCH' });

    // Reject TARGET_USER without targetUserId
    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'BAD_EMP_TARGET',
        type: 'EMP_TEST',
        audience: 'TARGET_USER',
        targetUserId: null,
        title: 'Missing Target',
        message: 'Must reject.',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_TARGET_USER_ID' });

    // Reject unsafe actionUrl schemes
    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'BAD_URL_JS',
        type: 'ADMIN_TEST',
        audience: 'ADMIN_ONLY',
        title: 'XSS Link',
        message: 'Must reject.',
        actionUrl: 'javascript:alert(1)',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_ACTION_URL' });

    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'BAD_URL_PROTO_REL',
        type: 'ADMIN_TEST',
        audience: 'ADMIN_ONLY',
        title: 'Open Redirect',
        message: 'Must reject.',
        actionUrl: '//evil.example/phish',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_ACTION_URL' });

    // Reject invalid UUID on markAsRead / dismiss
    await expect(NotificationService.markAsRead(ADMIN_A, 'not-a-uuid')).rejects.toBeInstanceOf(
      NotificationServiceError
    );
  });

  it('6 & 10. Enforces HTTP auth, preview-mode read-only, UUID validation, and preserves /api/attendance/admin-notifications', async () => {
    const app = createApp();

    // 1. Unauthenticated requests fail closed with 401
    const unauthList = await request(app).get('/api/notifications');
    expect(unauthList.status).toBe(401);

    const unauthReadAll = await request(app).post('/api/notifications/read-all');
    expect(unauthReadAll.status).toBe(401);

    const unauthReadOne = await request(app).post(`/api/notifications/${crypto.randomUUID()}/read`);
    expect(unauthReadOne.status).toBe(401);

    const unauthDismiss = await request(app).post(`/api/notifications/${crypto.randomUUID()}/dismiss`);
    expect(unauthDismiss.status).toBe(401);

    // Seed one ADMIN_ONLY and one EMPLOYEE_A1 notification
    const adminNotif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'HTTP_ADMIN_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'HTTP Payroll Alert',
      message: 'Pending payroll review.',
      actionUrl: '/payroll',
    });
    const empNotif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'HTTP_EMP_1',
      type: 'EMPLOYEE_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'HTTP Employee Alert',
      message: 'Personal update for Employee A1.',
      actionUrl: '/self-service',
    });

    // Helper to authenticate as a given AuthUser via Bearer token
    let currentUser: AuthUser = EMPLOYEE_A1;
    vi.spyOn(AuthService, 'verifySessionToken').mockImplementation(
      () =>
        ({
          userId: currentUser.userId,
          companyId: currentUser.companyId,
          role: currentUser.role,
          tokenVersion: currentUser.tokenVersion,
        }) as any
    );
    vi.spyOn(AuthService, 'validateSessionUser').mockImplementation(async () => currentUser);

    // 2. Employee GET /api/notifications returns ONLY own notification
    currentUser = EMPLOYEE_A1;
    const empListRes = await request(app)
      .get('/api/notifications?limit=10&offset=0')
      .set('Authorization', 'Bearer test-token');
    expect(empListRes.status).toBe(200);
    expect(empListRes.body.items).toHaveLength(1);
    expect(empListRes.body.items[0].id).toBe(empNotif.id);
    expect(empListRes.body.unreadCount).toBe(1);

    // 3. Employee attempting to read ADMIN_ONLY notification gets 404
    const empForbiddenRead = await request(app)
      .post(`/api/notifications/${adminNotif.id}/read`)
      .set('Authorization', 'Bearer test-token');
    expect(empForbiddenRead.status).toBe(404);

    // 4. Malformed UUID fails closed with 400
    const badUuidRes = await request(app)
      .post('/api/notifications/not-a-valid-uuid/read')
      .set('Authorization', 'Bearer test-token');
    expect(badUuidRes.status).toBe(400);

    // 5. Invalid query param fails closed with 400
    const badQueryRes = await request(app)
      .get('/api/notifications?limit=999')
      .set('Authorization', 'Bearer test-token');
    expect(badQueryRes.status).toBe(400);

    // 6. Employee marks own notification read via HTTP
    const empReadOk = await request(app)
      .post(`/api/notifications/${empNotif.id}/read`)
      .set('Authorization', 'Bearer test-token');
    expect(empReadOk.status).toBe(200);
    expect(empReadOk.body.isRead).toBe(true);
    expect(empReadOk.body.unreadCount).toBe(0);

    // 7. Employee dismisses own notification via HTTP
    const empDismissOk = await request(app)
      .post(`/api/notifications/${empNotif.id}/dismiss`)
      .set('Authorization', 'Bearer test-token');
    expect(empDismissOk.status).toBe(200);
    expect(empDismissOk.body.isDismissed).toBe(true);

    // 8. Admin sees ADMIN_ONLY notification and can call POST /api/notifications/read-all
    currentUser = ADMIN_A;
    const adminListRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', 'Bearer test-token');
    expect(adminListRes.status).toBe(200);
    expect(adminListRes.body.items.map((i: any) => i.id)).toEqual([adminNotif.id]);

    const adminReadAllRes = await request(app)
      .post('/api/notifications/read-all')
      .set('Authorization', 'Bearer test-token');
    expect(adminReadAllRes.status).toBe(200);
    expect(adminReadAllRes.body.markedReadCount).toBe(1);
    expect(adminReadAllRes.body.unreadCount).toBe(0);

    // 9. Preview session cannot mutate live notifications (403)
    currentUser = PREVIEW_ADMIN;
    const previewMutationRes = await request(app)
      .post('/api/notifications/read-all')
      .set('Authorization', 'Bearer test-token');
    expect(previewMutationRes.status).toBe(403);
    expect(previewMutationRes.body.error.code).toBe('PREVIEW_MODE_READ_ONLY');

    // 10. Existing /api/attendance/admin-notifications route remains preserved
    currentUser = ADMIN_A;
    const attendanceSpy = vi.spyOn(AttendanceService, 'getAdminNotifications').mockResolvedValue({
      items: [
        {
          id: 'att-alert-1',
          companyId: COMPANY_A_ID,
          type: 'INCOMPLETE_PUNCH',
          severity: 'WARN',
          title: 'Missing Check-Out Punch',
          message: 'Employee checked in without checkout.',
          employeeId: 'emp-1',
          employeeName: 'Jane Doe',
          employeeCode: 'EMP-001',
          workDate: '2026-12-26',
          actionUrl: '/attendance',
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
    });
    const adminAttendanceRes = await request(app)
      .get('/api/attendance/admin-notifications')
      .set('Authorization', 'Bearer test-token');
    expect(adminAttendanceRes.status).toBe(200);
    expect(adminAttendanceRes.body.total).toBe(1);
    expect(attendanceSpy).toHaveBeenCalledTimes(1);
  });

  it('11. Recovers idempotently from concurrent P2002 races on upsertNotification and blocks concurrent audience hijack', async () => {
    // Seed a concurrent winner that already exists in storage, but simulate the race where
    // the initial findUnique() saw null before the concurrent writer committed.
    const winner = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'RACE_DEDUPE_KEY',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Concurrent Winner Title',
      message: 'Initial winner message.',
      actionUrl: '/payroll',
    });

    // 11a. Same-audience concurrent duplicate hits P2002 on create -> recovers idempotently
    // Force initial findUnique to return null (pre-commit snapshot); subsequent re-read after P2002 sees winner
    store.notifFindUnique.mockImplementationOnce((async () => null) as any);

    const recovered = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'RACE_DEDUPE_KEY',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Concurrent Duplicate Updated Title',
      message: 'Updated idempotently after P2002.',
      actionUrl: '/payroll',
    });

    expect(recovered.id).toBe(winner.id);
    expect(recovered.created).toBe(false);
    expect(store.notifications).toHaveLength(1);
    expect(store.notifications[0].title).toBe('Concurrent Duplicate Updated Title');

    // 11b. Conflicting-audience concurrent writer hits P2002 -> throws 409 DEDUPE_AUDIENCE_CONFLICT
    // and MUST NOT overwrite the winner's title, message, audience, or targetUserId!
    store.notifFindUnique.mockImplementationOnce((async () => null) as any);

    await expect(
      NotificationService.upsertNotification({
        companyId: COMPANY_A_ID,
        dedupeKey: 'RACE_DEDUPE_KEY',
        type: 'EMPLOYEE_UPDATE',
        severity: 'ERROR',
        audience: 'TARGET_USER',
        targetUserId: EMPLOYEE_A1_ID,
        title: 'Hijacked Title Must Never Commit',
        message: 'Hijacked body.',
        actionUrl: '/self-service',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEDUPE_AUDIENCE_CONFLICT',
    });

    expect(store.notifications).toHaveLength(1);
    expect(store.notifications[0].audience).toBe('ADMIN_ONLY');
    expect(store.notifications[0].targetUserId).toBeNull();
    expect(store.notifications[0].title).toBe('Concurrent Duplicate Updated Title');

    // 11c. Custom txClient pass-through executes against provided transaction client
    const txCreateSpy = vi.fn().mockResolvedValue({
      id: 'tx-notif-id-1',
      companyId: COMPANY_A_ID,
      dedupeKey: 'TX_CLIENT_KEY',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
    });
    const fakeTxClient = {
      user: { findFirst: vi.fn().mockResolvedValue({ id: EMPLOYEE_A1_ID }) },
      notification: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: txCreateSpy,
        updateMany: vi.fn(),
      },
    } as any;

    const txResult = await NotificationService.upsertNotification(
      {
        companyId: COMPANY_A_ID,
        dedupeKey: 'TX_CLIENT_KEY',
        type: 'EMPLOYEE_UPDATE',
        audience: 'TARGET_USER',
        targetUserId: EMPLOYEE_A1_ID,
        title: 'Transactional Notice',
        message: 'Written inside caller transaction.',
      },
      fakeTxClient
    );
    expect(txResult).toEqual({
      id: 'tx-notif-id-1',
      companyId: COMPANY_A_ID,
      dedupeKey: 'TX_CLIENT_KEY',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      created: true,
    });
    expect(txCreateSpy).toHaveBeenCalledTimes(1);
  });

  it('12. Recovers idempotently from concurrent P2002 races on markAsRead and dismissNotification', async () => {
    const notif = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'CONCURRENT_STATE_TEST',
      type: 'EMPLOYEE_UPDATE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Concurrent State Notice',
      message: 'Test concurrent read/dismiss.',
      actionUrl: '/self-service',
    });

    // Pre-insert the concurrent winner's NotificationUserState row, while forcing the initial
    // findUnique to return null so state.create() throws P2002 and exercises the recovery branch.
    const originalReadAt = new Date('2026-12-26T08:00:00.000Z');
    store.states.push({
      id: crypto.randomUUID(),
      companyId: COMPANY_A_ID,
      notificationId: notif.id,
      userId: EMPLOYEE_A1_ID,
      isRead: true,
      readAt: originalReadAt,
      isDismissed: false,
      dismissedAt: null,
    });

    store.stateFindUnique.mockImplementationOnce((async () => null) as any);

    const readRes = await NotificationService.markAsRead(EMPLOYEE_A1, notif.id);
    expect(readRes.isRead).toBe(true);
    expect(readRes.readAt).toBe(originalReadAt.toISOString());
    expect(readRes.unreadCount).toBe(0);
    expect(store.states).toHaveLength(1);

    // Now test concurrent P2002 race on dismissNotification -> preserves original readAt and sets isDismissed=true
    store.stateFindUnique.mockImplementationOnce((async () => null) as any);

    const dismissRes = await NotificationService.dismissNotification(EMPLOYEE_A1, notif.id);
    expect(dismissRes.isDismissed).toBe(true);
    expect(dismissRes.isRead).toBe(true);
    expect(dismissRes.readAt).toBe(originalReadAt.toISOString());
    expect(dismissRes.dismissedAt).toBeTruthy();
    expect(dismissRes.unreadCount).toBe(0);
    expect(store.states).toHaveLength(1);
  });

  it('13. Supports CANCELLED status cleanly without marking resolvedAt and excludes CANCELLED from active feed', async () => {
    const created = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'CANCELLABLE_ALERT',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Cancellable Reminder',
      message: 'Will be cancelled.',
      actionUrl: '/payroll',
      status: 'ACTIVE',
    });

    expect((await NotificationService.listNotifications(ADMIN_A)).items.map((i) => i.id)).toContain(
      created.id
    );

    const cancelled = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'CANCELLABLE_ALERT',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Cancellable Reminder',
      message: 'Cancelled because period was superseded.',
      actionUrl: '/payroll',
      status: 'CANCELLED',
    });

    expect(cancelled.id).toBe(created.id);
    expect(cancelled.created).toBe(false);
    const row = store.notifications.find((n) => n.id === created.id);
    expect(row?.status).toBe('CANCELLED');
    expect(row?.resolvedAt).toBeNull();

    // Cancelled notifications are excluded from active feed and unread count
    const feed = await NotificationService.listNotifications(ADMIN_A);
    expect(feed.items.map((i) => i.id)).not.toContain(created.id);
    expect(feed.unreadCount).toBe(0);
  });

  it('14. Supports pagination, unreadOnly filtering, GET /api/notifications/unread-count, preview-mode GET blocking, and cookie CSRF protection', async () => {
    const app = createApp();

    // Seed 3 employee notifications and 1 admin notification
    const e1 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAGE_EMP_1',
      type: 'LEAVE_REQUEST_APPROVED',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Notice 1',
      message: 'First employee notice.',
      actionUrl: '/leave',
    });
    const e2 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAGE_EMP_2',
      type: 'EXPENSE_CLAIM_MANAGER_APPROVED',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Notice 2',
      message: 'Second employee notice.',
      actionUrl: '/expenses',
    });
    const e3 = await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAGE_EMP_3',
      type: 'PAYSLIP_PUBLISHED',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: EMPLOYEE_A1_ID,
      title: 'Notice 3',
      message: 'Third employee notice.',
      actionUrl: '/payroll',
    });
    await NotificationService.upsertNotification({
      companyId: COMPANY_A_ID,
      dedupeKey: 'PAGE_ADMIN_1',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Admin Alert',
      message: 'Admin-only alert.',
      actionUrl: '/payroll',
    });

    // Mark e2 read so employee has 2 unread and 3 total
    await NotificationService.markAsRead(EMPLOYEE_A1, e2.id);

    // Unauthenticated unread-count fails closed with 401
    const unauthUnread = await request(app).get('/api/notifications/unread-count');
    expect(unauthUnread.status).toBe(401);

    let currentUser: AuthUser = EMPLOYEE_A1;
    vi.spyOn(AuthService, 'verifySessionToken').mockImplementation(
      () =>
        ({
          userId: currentUser.userId,
          companyId: currentUser.companyId,
          role: currentUser.role,
          tokenVersion: currentUser.tokenVersion,
        }) as any
    );
    vi.spyOn(AuthService, 'validateSessionUser').mockImplementation(async () => currentUser);

    // Employee unread-count returns 2 (never includes ADMIN_ONLY)
    const empUnreadRes = await request(app)
      .get('/api/notifications/unread-count')
      .set('Authorization', 'Bearer test-token');
    expect(empUnreadRes.status).toBe(200);
    expect(empUnreadRes.body).toEqual({ unreadCount: 2 });

    // Admin unread-count returns 1 (ADMIN_ONLY, never EMPLOYEE_A1's TARGET_USER)
    currentUser = ADMIN_A;
    const adminUnreadRes = await request(app)
      .get('/api/notifications/unread-count')
      .set('Authorization', 'Bearer test-token');
    expect(adminUnreadRes.status).toBe(200);
    expect(adminUnreadRes.body).toEqual({ unreadCount: 1 });

    // Pagination page 1 (limit=2, offset=0) -> e3, e2 (newest first), hasMore=true
    currentUser = EMPLOYEE_A1;
    const page1 = await request(app)
      .get('/api/notifications?limit=2&offset=0')
      .set('Authorization', 'Bearer test-token');
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((i: any) => i.id)).toEqual([e3.id, e2.id]);
    expect(page1.body.total).toBe(3);
    expect(page1.body.unreadCount).toBe(2);
    expect(page1.body.hasMore).toBe(true);

    // Pagination page 2 (limit=2, offset=2) -> e1, hasMore=false
    const page2 = await request(app)
      .get('/api/notifications?limit=2&offset=2')
      .set('Authorization', 'Bearer test-token');
    expect(page2.status).toBe(200);
    expect(page2.body.items.map((i: any) => i.id)).toEqual([e1.id]);
    expect(page2.body.total).toBe(3);
    expect(page2.body.hasMore).toBe(false);

    // unreadOnly=true returns only e3 and e1
    const unreadOnlyRes = await request(app)
      .get('/api/notifications?unreadOnly=true&limit=25&offset=0')
      .set('Authorization', 'Bearer test-token');
    expect(unreadOnlyRes.status).toBe(200);
    expect(unreadOnlyRes.body.items.map((i: any) => i.id)).toEqual([e3.id, e1.id]);
    expect(unreadOnlyRes.body.total).toBe(2);
    expect(unreadOnlyRes.body.unreadCount).toBe(2);

    // Preview sessions fail closed with 403 on GET /notifications and GET /notifications/unread-count
    currentUser = PREVIEW_ADMIN;
    const previewList = await request(app)
      .get('/api/notifications')
      .set('Authorization', 'Bearer test-token');
    expect(previewList.status).toBe(403);
    expect(previewList.body.error.code).toBe('PREVIEW_MODE_READ_ONLY');

    const previewUnread = await request(app)
      .get('/api/notifications/unread-count')
      .set('Authorization', 'Bearer test-token');
    expect(previewUnread.status).toBe(403);
    expect(previewUnread.body.error.code).toBe('PREVIEW_MODE_READ_ONLY');

    // Cookie CSRF protection on POST /notifications/:id/read, /dismiss, /read-all
    currentUser = EMPLOYEE_A1;
    const cookieHeader = `${SESSION_COOKIE_NAME}=signed-cookie-session`;

    // Missing Origin/Referer & X-Requested-With -> 403 CSRF rejected
    const csrfMissingOrigin = await request(app)
      .post(`/api/notifications/${e1.id}/read`)
      .set('Cookie', cookieHeader);
    expect(csrfMissingOrigin.status).toBe(403);
    expect(csrfMissingOrigin.body.error.code).toBe('CSRF_ORIGIN_MISSING');

    // Valid Host/Origin but missing X-Requested-With: CoreERP -> 403 CSRF_HEADER_REQUIRED
    const csrfMissingHeader = await request(app)
      .post(`/api/notifications/${e1.id}/dismiss`)
      .set('Host', 'localhost:3000')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', cookieHeader);
    expect(csrfMissingHeader.status).toBe(403);
    expect(csrfMissingHeader.body.error.code).toBe('CSRF_HEADER_REQUIRED');

    // Cross-origin -> 403 CSRF_ORIGIN_MISMATCH
    const csrfCrossOrigin = await request(app)
      .post('/api/notifications/read-all')
      .set('Host', 'localhost:3000')
      .set('Origin', 'https://evil.example')
      .set('X-Requested-With', 'CoreERP')
      .set('Cookie', cookieHeader);
    expect(csrfCrossOrigin.status).toBe(403);
    expect(csrfCrossOrigin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Valid same-origin + X-Requested-With: CoreERP -> 200 OK
    const csrfValidRead = await request(app)
      .post(`/api/notifications/${e1.id}/read`)
      .set('Host', 'localhost:3000')
      .set('Origin', 'http://localhost:3000')
      .set('X-Requested-With', 'CoreERP')
      .set('Cookie', cookieHeader);
    expect(csrfValidRead.status).toBe(200);
    expect(csrfValidRead.body.isRead).toBe(true);
    expect(csrfValidRead.body.unreadCount).toBe(1);
  });

  it('15. Leave workflow emits TARGET_USER notifications for approval/rejection, skips null userId, enforces tenant isolation, and never rolls back on delivery error', async () => {
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    const leaveIdApprove = crypto.randomUUID();
    const leaveIdReject = crypto.randomUUID();
    const leaveIdNoUser = crypto.randomUUID();

    const makeLeaveRow = (id: string, userId: string | null) => ({
      id,
      companyId: COMPANY_A_ID,
      employeeId: crypto.randomUUID(),
      leaveTypeId: crypto.randomUUID(),
      status: 'PENDING',
      startDate: new Date('2026-12-28T00:00:00.000Z'),
      endDate: new Date('2026-12-29T00:00:00.000Z'),
      daysCount: 2,
      reason: 'Family event',
      rejectionReason: null,
      reviewedByUserId: null,
      reviewedAt: null,
      createdAt: new Date('2026-12-26T08:00:00.000Z'),
      updatedAt: new Date('2026-12-26T08:00:00.000Z'),
      employee: { employeeCode: 'EMP-001', fullName: 'Employee A1', userId },
      leaveType: { code: 'AL', name: 'Annual Leave' },
      reviewedByUser: { fullName: 'Admin User' },
    });

    const leaveRows = new Map<string, any>([
      [leaveIdApprove, makeLeaveRow(leaveIdApprove, EMPLOYEE_A1_ID)],
      [leaveIdReject, makeLeaveRow(leaveIdReject, EMPLOYEE_A1_ID)],
      [leaveIdNoUser, makeLeaveRow(leaveIdNoUser, null)],
    ]);

    vi.spyOn(prisma.leaveRequest, 'findUnique').mockImplementation((async (args: any) => {
      return leaveRows.get(args?.where?.id) ?? null;
    }) as any);

    vi.spyOn(prisma.leaveRequest, 'update').mockImplementation((async (args: any) => {
      const existing = leaveRows.get(args.where.id);
      const next = { ...existing, ...args.data, updatedAt: new Date('2026-12-26T09:00:00.000Z') };
      leaveRows.set(args.where.id, next);
      return next;
    }) as any);

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => {
      if (typeof fn === 'function') {
        return fn({
          notification: prisma.notification,
          notificationUserState: prisma.notificationUserState,
          user: prisma.user,
          leaveRequest: prisma.leaveRequest,
        });
      }
      return Promise.all(fn);
    }) as any);

    // 1. Leave Approved -> Employee A1 receives INFO TARGET_USER notification with /leave
    const approved = await LeaveService.reviewLeaveRequest(ADMIN_A, leaveIdApprove, 'APPROVE');
    expect(approved.status).toBe('APPROVED');

    // 2. Leave Rejected -> Employee A1 receives WARN TARGET_USER notification with /leave
    const rejected = await LeaveService.reviewLeaveRequest(
      ADMIN_A,
      leaveIdReject,
      'REJECT',
      'Team coverage required'
    );
    expect(rejected.status).toBe('REJECTED');

    // 3. Employee without linked User (userId: null) -> skips cleanly, no notification created
    const noUserApproved = await LeaveService.reviewLeaveRequest(ADMIN_A, leaveIdNoUser, 'APPROVE');
    expect(noUserApproved.status).toBe('APPROVED');

    const emp1Feed = await NotificationService.listNotifications(EMPLOYEE_A1);
    expect(emp1Feed.items).toHaveLength(2);
    expect(emp1Feed.items.map((i) => i.type).sort()).toEqual([
      'LEAVE_REQUEST_APPROVED',
      'LEAVE_REQUEST_REJECTED',
    ]);
    expect(emp1Feed.items.every((i) => i.actionUrl === '/leave' && i.audience === 'TARGET_USER')).toBe(
      true
    );

    // Tenant & peer isolation: Employee A2 and Employee B1 see nothing
    expect((await NotificationService.listNotifications(EMPLOYEE_A2)).items).toEqual([]);
    expect((await NotificationService.listNotifications(EMPLOYEE_B1)).items).toEqual([]);

    // 4. Transaction safety: notification DB error after commit MUST NOT fail reviewLeaveRequest
    const leaveIdFailNotif = crypto.randomUUID();
    leaveRows.set(leaveIdFailNotif, makeLeaveRow(leaveIdFailNotif, EMPLOYEE_A1_ID));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.notifCreate.mockRejectedValueOnce(new Error('Simulated notification write failure'));

    const resilientApprove = await LeaveService.reviewLeaveRequest(
      ADMIN_A,
      leaveIdFailNotif,
      'APPROVE'
    );
    expect(resilientApprove.status).toBe('APPROVED');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls[0])).not.toContain('Family event');
  });

  it('16. Expense Claim workflow emits stage-deduplicated TARGET_USER notifications for Manager, Accounts, and Payment without rolling back on failure', async () => {
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(ExpenseClaimService, 'getEmployeeForUser').mockResolvedValue(null);
    vi.spyOn(ExpenseClaimService, 'verifyFiscalPeriodOpen').mockResolvedValue({ id: 'fp-1' } as any);
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: crypto.randomUUID(),
      voucherNumber: 'JV-2026-001',
    } as any);

    const claimId = crypto.randomUUID();
    const claimNoUserId = crypto.randomUUID();
    const employeeId = crypto.randomUUID();
    const payableLedgerId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const expenseLedgerId = crypto.randomUUID();

    const baseClaim = (id: string, status: string, userId: string | null) => ({
      id,
      companyId: COMPANY_A_ID,
      claimNumber: id === claimId ? 'EXP-2026-0042' : 'EXP-2026-0043',
      title: 'Client travel',
      expenseDate: new Date('2026-12-20T00:00:00.000Z'),
      totalAmount: '450.00',
      status,
      employeeId,
      managerId: null,
      managerApprovedById: status === 'MANAGER_APPROVED' ? VICE_ADMIN_A_ID : null,
      payableLedgerId,
      employee: {
        id: employeeId,
        companyId: COMPANY_A_ID,
        fullName: 'Employee A1',
        employeeCode: 'EMP-001',
        userId,
        ledgerId: payableLedgerId,
      },
      lines: [
        {
          id: crypto.randomUUID(),
          expenseLedgerId,
          amount: '450.00',
          description: 'Flight',
          expenseLedger: {
            id: expenseLedgerId,
            companyId: COMPANY_A_ID,
            name: 'Travel Expense',
            isActive: true,
            group: { rootType: 'EXPENSE' },
          },
        },
      ],
    });

    const claims = new Map<string, any>([
      [claimId, baseClaim(claimId, 'SUBMITTED', EMPLOYEE_A1_ID)],
      [claimNoUserId, baseClaim(claimNoUserId, 'SUBMITTED', null)],
    ]);

    vi.spyOn(prisma.expenseClaim, 'findUnique').mockImplementation((async (args: any) => {
      return claims.get(args?.where?.id) ?? null;
    }) as any);
    vi.spyOn(prisma.expenseClaim, 'updateMany').mockImplementation((async (args: any) => {
      const c = claims.get(args?.where?.id);
      if (!c) return { count: 0 };
      Object.assign(c, args.data);
      return { count: 1 };
    }) as any);
    vi.spyOn(prisma.expenseClaim, 'update').mockImplementation((async (args: any) => {
      const c = claims.get(args?.where?.id);
      Object.assign(c, args.data);
      return c;
    }) as any);
    vi.spyOn(prisma.expenseClaimEvent, 'create').mockResolvedValue({ id: crypto.randomUUID() } as any);
    vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      if (id === bankLedgerId) {
        return {
          id: bankLedgerId,
          companyId: COMPANY_A_ID,
          name: 'Operating Bank',
          isActive: true,
          openingBalance: '100000.00',
          openingBalanceType: 'DEBIT',
          group: { rootType: 'ASSET' },
        };
      }
      if (id === payableLedgerId) {
        return {
          id: payableLedgerId,
          companyId: COMPANY_A_ID,
          name: 'Employee A1 Main Ledger',
          isActive: true,
          openingBalance: '10000.00',
          openingBalanceType: 'CREDIT',
          group: { rootType: 'LIABILITY' },
        };
      }
      return {
        id: expenseLedgerId,
        companyId: COMPANY_A_ID,
        name: 'Travel Expense',
        isActive: true,
        group: { rootType: 'EXPENSE' },
      };
    }) as any);
    vi.spyOn(prisma.journalLine, 'aggregate').mockResolvedValue({
      _sum: { debit: '0', credit: '5000.00' },
    } as any);
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(ExpenseClaimService, 'getClaimById').mockImplementation((async (_actor: any, id: string) => {
      const c = claims.get(id);
      return { id, status: c.status, claimNumber: c.claimNumber } as any;
    }) as any);
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) =>
      fn({
        $queryRaw: prisma.$queryRaw,
        expenseClaim: prisma.expenseClaim,
        expenseClaimEvent: prisma.expenseClaimEvent,
        accountLedger: prisma.accountLedger,
        journalLine: prisma.journalLine,
        company: prisma.company,
        fiscalPeriod: prisma.fiscalPeriod,
        employee: prisma.employee,
      })) as any);

    // 1. Manager Approve
    await ExpenseClaimService.reviewAsManager(VICE_ADMIN_A, claimId, { decision: 'APPROVE' });
    // 2. Accounts Reject (test Accounts decision)
    claims.get(claimId).status = 'MANAGER_APPROVED';
    claims.get(claimId).managerApprovedById = VICE_ADMIN_A_ID;
    await ExpenseClaimService.reviewAsAccounts(ADMIN_A, claimId, {
      decision: 'REJECT',
      reason: 'Missing receipt',
    });
    // 3. Payment Completed (test legacy ACCOUNTS_APPROVED -> PAID)
    claims.get(claimId).status = 'ACCOUNTS_APPROVED';
    await ExpenseClaimService.recordPayment(ADMIN_A, claimId, {
      paymentMethod: 'BANK_TRANSFER',
      bankLedgerId,
      paymentReference: 'UTR-SECRET-9988',
    });
    // 4. Missing claimant userId -> skips notification cleanly
    await ExpenseClaimService.reviewAsManager(VICE_ADMIN_A, claimNoUserId, {
      decision: 'REJECT',
      reason: 'Invalid claim',
    });

    const emp1Feed = await NotificationService.listNotifications(EMPLOYEE_A1);
    expect(emp1Feed.items).toHaveLength(3);
    expect(emp1Feed.items.map((i) => i.type).sort()).toEqual([
      'EXPENSE_CLAIM_ACCOUNTS_REJECTED',
      'EXPENSE_CLAIM_MANAGER_APPROVED',
      'EXPENSE_CLAIM_PAID',
    ]);
    expect(emp1Feed.items.every((i) => i.actionUrl === '/expenses')).toBe(true);
    // Must not leak sensitive payout reference or amount in notification message
    const paidNotif = emp1Feed.items.find((i) => i.type === 'EXPENSE_CLAIM_PAID')!;
    expect(paidNotif.message).not.toContain('450');
    expect(paidNotif.message).not.toContain('UTR-SECRET-9988');

    // 5. Deduplication on retry with same stage dedupeKey
    const retryRes = await NotificationService.emitEmployeeNotificationSafely({
      companyId: COMPANY_A_ID,
      targetUserId: EMPLOYEE_A1_ID,
      dedupeKey: `EXPENSE_CLAIM:${claimId}:PAID`,
      type: 'EXPENSE_CLAIM_PAID',
      severity: 'INFO',
      title: 'Expense Reimbursement Paid',
      message: 'Reimbursement payment for your expense claim EXP-2026-0042 has been completed.',
      actionUrl: '/expenses',
    });
    expect(retryRes.delivered).toBe(true);
    expect(retryRes.created).toBe(false);
    expect((await NotificationService.listNotifications(EMPLOYEE_A1)).items).toHaveLength(3);
  });

  it('17. Payroll postPeriod emits per-employee payslip notifications without salary leakage, respects company isolation & inactive users, and handles retries safely', async () => {
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(PayrollService, 'assertMonthEndedForPayroll').mockResolvedValue({
      eligible: true,
      companyTimezone: 'UTC',
      asOfDate: '2027-01-02',
    } as any);
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: crypto.randomUUID(),
      voucherNumber: 'JV-PAY-001',
    } as any);

    const periodId = crypto.randomUUID();
    const expenseLedgerId = crypto.randomUUID();
    const payableLedgerId = crypto.randomUUID();
    const empA1RecordId = crypto.randomUUID();
    const empA2RecordId = crypto.randomUUID();
    const empNoLoginId = crypto.randomUUID();
    const empInactiveId = crypto.randomUUID();
    const inactiveUserId = crypto.randomUUID();

    store.users.push({ id: inactiveUserId, companyId: COMPANY_A_ID, isActive: false });

    vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValue({
      expenseLedgerId,
      payableLedgerId,
      deductionsLedgerId: null,
      settingSnapshot: { expenseLedgerId, payableLedgerId, deductionsLedgerId: null },
    });

    const periodState: any = {
      id: periodId,
      companyId: COMPANY_A_ID,
      name: 'December 2026',
      year: 2026,
      month: 12,
      startDate: new Date('2026-12-01T00:00:00.000Z'),
      endDate: new Date('2026-12-31T00:00:00.000Z'),
      status: 'ACCOUNTS_APPROVED',
      accountsApprovedByUserId: VICE_ADMIN_A_ID,
      payslips: [
        {
          id: crypto.randomUUID(),
          employeeId: empA1RecordId,
          grossSalary: '85000.00',
          deductions: '5000.00',
          netSalary: '80000.00',
          employee: {
            id: empA1RecordId,
            fullName: 'Employee A1',
            employeeCode: 'EMP-001',
            ledgerId: null,
            userId: EMPLOYEE_A1_ID,
          },
        },
        {
          id: crypto.randomUUID(),
          employeeId: empA2RecordId,
          grossSalary: '62500.00',
          deductions: '2500.00',
          netSalary: '60000.00',
          employee: {
            id: empA2RecordId,
            fullName: 'Employee A2',
            employeeCode: 'EMP-002',
            ledgerId: null,
            userId: EMPLOYEE_A2_ID,
          },
        },
        {
          id: crypto.randomUUID(),
          employeeId: empNoLoginId,
          grossSalary: '40000.00',
          deductions: '0.00',
          netSalary: '40000.00',
          employee: {
            id: empNoLoginId,
            fullName: 'No Login Worker',
            employeeCode: 'EMP-003',
            ledgerId: null,
            userId: null,
          },
        },
        {
          id: crypto.randomUUID(),
          employeeId: empInactiveId,
          grossSalary: '35000.00',
          deductions: '0.00',
          netSalary: '35000.00',
          employee: {
            id: empInactiveId,
            fullName: 'Inactive User Employee',
            employeeCode: 'EMP-004',
            ledgerId: null,
            userId: inactiveUserId,
          },
        },
      ],
    };

    vi.spyOn(prisma.payrollPeriod, 'findUnique').mockImplementation((async () => periodState) as any);
    vi.spyOn(prisma.payrollPeriod, 'update').mockImplementation((async (args: any) => {
      Object.assign(periodState, args.data);
      return periodState;
    }) as any);
    vi.spyOn(prisma.payslip, 'updateMany').mockResolvedValue({ count: 4 } as any);
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as any);
    vi.spyOn(PayrollService, 'getPeriodById').mockImplementation((async () => ({
      id: periodId,
      status: periodState.status,
      name: periodState.name,
    })) as any);
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) =>
      fn({
        $queryRaw: prisma.$queryRaw,
        payrollPeriod: prisma.payrollPeriod,
        payslip: prisma.payslip,
      })) as any);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Post period -> commits and notifies active employees A1 & A2 only
    const posted = await PayrollService.postPeriod(ADMIN_A, periodId);
    expect(posted.status).toBe('POSTED');

    const emp1Feed = await NotificationService.listNotifications(EMPLOYEE_A1);
    const emp2Feed = await NotificationService.listNotifications(EMPLOYEE_A2);
    const empBFeed = await NotificationService.listNotifications(EMPLOYEE_B1);

    expect(emp1Feed.items).toHaveLength(1);
    expect(emp2Feed.items).toHaveLength(1);
    expect(empBFeed.items).toHaveLength(0);

    // Verify safe /payroll URL and strict exclusion of salary/gross/net/deduction figures
    for (const item of [...emp1Feed.items, ...emp2Feed.items]) {
      expect(item.type).toBe('PAYSLIP_PUBLISHED');
      expect(item.audience).toBe('TARGET_USER');
      expect(item.actionUrl).toBe('/payroll');
      expect(item.title).toBe('Payslip Published');
      expect(item.message).toContain('December 2026');
      expect(item.message).not.toMatch(/85000|80000|62500|60000|5000|2500/);
    }

    // Inactive user skipped safely without failing postPeriod (logged non-fatally)
    expect(store.notifications).toHaveLength(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // 2. Duplicate/idempotent postPeriod call on already-POSTED period emits zero additional notifications
    const createCountBeforeRetry = store.notifCreate.mock.calls.length;
    const retryPosted = await PayrollService.postPeriod(ADMIN_A, periodId);
    expect(retryPosted.status).toBe('POSTED');
    expect(store.notifCreate.mock.calls.length).toBe(createCountBeforeRetry);
    expect(store.notifications).toHaveLength(2);
  });
});
