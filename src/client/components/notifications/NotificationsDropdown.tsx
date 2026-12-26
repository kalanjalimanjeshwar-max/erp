import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Bell,
  AlertTriangle,
  CheckCircle2,
  AlertCircle,
  Info,
  HelpCircle,
  Clock,
  ExternalLink,
  RefreshCw,
  Check,
  CheckCheck,
  X,
} from 'lucide-react';
import { api, ApiError } from '../../services/api.ts';
import { OPERATIONAL_TABS } from '../../utils/authSessionState.ts';
import {
  AdminNotificationItem,
  AuthUser,
  NotificationSeverity,
  PersistentNotificationItem,
} from '../../../shared/types.ts';

interface NotificationsDropdownProps {
  currentUser: AuthUser;
  onNavigate?: (tab: string) => void;
}

const ADMIN_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN']);

const ALLOWED_MODULE_TABS: ReadonlySet<string> = OPERATIONAL_TABS;

function resolveInternalTabFromActionUrl(actionUrl?: string | null): string | null {
  if (!actionUrl || !actionUrl.startsWith('/') || actionUrl.startsWith('//')) {
    return null;
  }
  const firstSegment = actionUrl.slice(1).split(/[/?#]/)[0]?.toLowerCase() || '';
  if (ALLOWED_MODULE_TABS.has(firstSegment)) {
    return firstSegment;
  }
  return null;
}

function formatNotificationTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getSeverityBadgeClasses(severity: NotificationSeverity): string {
  switch (severity) {
    case 'ERROR':
      return 'bg-rose-950/70 text-rose-300 border-rose-800/70';
    case 'WARN':
      return 'bg-amber-950/70 text-amber-300 border-amber-800/70';
    default:
      return 'bg-indigo-950/70 text-indigo-300 border-indigo-800/70';
  }
}

function getPersistentSeverityIcon(severity: NotificationSeverity) {
  switch (severity) {
    case 'ERROR':
      return <AlertCircle className="w-4 h-4 text-rose-400" />;
    case 'WARN':
      return <AlertTriangle className="w-4 h-4 text-amber-400" />;
    default:
      return <Info className="w-4 h-4 text-indigo-400" />;
  }
}

function getAttendanceAlertIcon(type: string, severity: string) {
  if (severity === 'ERROR') return <AlertCircle className="w-4 h-4 text-rose-400" />;
  switch (type) {
    case 'HOURS_COMPLETED':
      return <CheckCircle2 className="w-4 h-4 text-emerald-400" />;
    case 'SHORT_HOURS':
      return <Clock className="w-4 h-4 text-amber-400" />;
    case 'INCOMPLETE_PUNCH':
      return <AlertTriangle className="w-4 h-4 text-rose-400" />;
    case 'NO_SHIFT_ASSIGNED':
      return <HelpCircle className="w-4 h-4 text-amber-400" />;
    default:
      return <AlertCircle className="w-4 h-4 text-indigo-400" />;
  }
}

function buildPreviewPersistentNotifications(currentUser: AuthUser): PersistentNotificationItem[] {
  const nowIso = new Date().toISOString();
  if (ADMIN_ROLES.has(currentUser.role)) {
    return [
      {
        id: 'preview-notif-payroll-reminder',
        companyId: currentUser.companyId || 'preview-co',
        type: 'PAYROLL_MONTH_END_REMINDER',
        severity: 'WARN',
        audience: 'ADMIN_ONLY',
        title: 'Month-End Payroll Review Pending',
        message: 'Current month payroll draft is awaiting accounts and admin approval before posting.',
        actionUrl: '/payroll',
        status: 'ACTIVE',
        isRead: false,
        readAt: null,
        isDismissed: false,
        dismissedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];
  }

  return [
    {
      id: 'preview-notif-employee-welcome',
      companyId: currentUser.companyId || 'preview-co',
      type: 'IN_APP_NOTIFICATION_READY',
      severity: 'INFO',
      audience: 'TARGET_USER',
      title: 'Personal Notifications Enabled',
      message: 'Your payroll, attendance, leave, and reimbursement updates will appear here.',
      actionUrl: '/self-service',
      status: 'ACTIVE',
      isRead: false,
      readAt: null,
      isDismissed: false,
      dismissedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
}

function buildPreviewAdminAttendanceAlerts(currentUser: AuthUser): AdminNotificationItem[] {
  if (!ADMIN_ROLES.has(currentUser.role)) {
    return [];
  }
  const today = new Date().toISOString().split('T')[0];
  return [
    {
      id: `emp-01_INCOMPLETE_PUNCH_${today}`,
      companyId: currentUser.companyId || 'preview-co',
      type: 'INCOMPLETE_PUNCH',
      severity: 'WARN',
      title: 'Missing Check-Out Punch',
      message: 'Jane Employee (EMP-001) checked in today but has not punched out yet.',
      employeeId: 'emp-01',
      employeeName: 'Jane Employee',
      employeeCode: 'EMP-001',
      workDate: today,
      actionUrl: '/attendance',
      createdAt: new Date().toISOString(),
    },
    {
      id: `emp-02_NO_SHIFT_ASSIGNED_${today}`,
      companyId: currentUser.companyId || 'preview-co',
      type: 'NO_SHIFT_ASSIGNED',
      severity: 'WARN',
      title: 'Unassigned Working Schedule',
      message: 'Robert Fox (EMP-002) has no assigned shift. Working hours are unavailable.',
      employeeId: 'emp-02',
      employeeName: 'Robert Fox',
      employeeCode: 'EMP-002',
      workDate: today,
      actionUrl: '/employees',
      createdAt: new Date().toISOString(),
    },
  ];
}

export const NotificationsDropdown: React.FC<NotificationsDropdownProps> = ({
  currentUser,
  onNavigate,
}) => {
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [persistentItems, setPersistentItems] = useState<PersistentNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [attendanceAlerts, setAttendanceAlerts] = useState<AdminNotificationItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isMarkingAll, setIsMarkingAll] = useState<boolean>(false);
  const [pendingItemIds, setPendingItemIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef<boolean>(true);
  const fetchSeqRef = useRef<number>(0);
  const previewSeedKeyRef = useRef<string | null>(null);

  const isAdminRole = ADMIN_ROLES.has(currentUser.role);
  const userIdentityKey = `${currentUser.companyId}:${currentUser.userId || currentUser.id}:${currentUser.role}:${currentUser.isPreview ? 'preview' : 'live'}`;
  const totalBadgeCount = unreadCount + (isAdminRole ? attendanceAlerts.length : 0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      fetchSeqRef.current += 1;
    };
  }, []);

  const fetchNotifications = useCallback(async () => {
    const requestSeq = ++fetchSeqRef.current;

    if (currentUser.isPreview) {
      // Seed preview notifications once per preview identity; preserve read/dismiss state across reopenings
      if (previewSeedKeyRef.current !== userIdentityKey) {
        previewSeedKeyRef.current = userIdentityKey;
        const previewPersistent = buildPreviewPersistentNotifications(currentUser);
        setPersistentItems(previewPersistent);
        setUnreadCount(previewPersistent.filter((item) => !item.isRead && !item.isDismissed).length);
        setAttendanceAlerts(buildPreviewAdminAttendanceAlerts(currentUser));
      }
      setError(null);
      setIsLoading(false);
      return;
    }

    previewSeedKeyRef.current = null;
    setIsLoading(true);
    setError(null);
    try {
      if (isAdminRole) {
        const [persistentResult, attendanceResult] = await Promise.allSettled([
          api.getNotifications({ limit: 25 }),
          api.getAdminNotifications(),
        ]);

        if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
          return;
        }

        const errors: string[] = [];

        if (persistentResult.status === 'fulfilled') {
          setPersistentItems(persistentResult.value.items || []);
          setUnreadCount(persistentResult.value.unreadCount ?? 0);
        } else {
          const apiErr = persistentResult.reason as ApiError;
          errors.push(apiErr?.message || 'Failed to load persistent notifications.');
        }

        if (attendanceResult.status === 'fulfilled') {
          setAttendanceAlerts(attendanceResult.value.items || []);
        } else {
          const apiErr = attendanceResult.reason as ApiError;
          errors.push(apiErr?.message || 'Failed to load shift & attendance alerts.');
        }

        if (errors.length > 0) {
          setError(errors.join(' '));
        }
      } else {
        const persistentRes = await api.getNotifications({ limit: 25 });
        if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
          return;
        }
        setPersistentItems(persistentRes.items || []);
        setUnreadCount(persistentRes.unreadCount ?? 0);
        setAttendanceAlerts([]);
      }
    } catch (err: unknown) {
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      const apiErr = err as ApiError;
      setError(apiErr?.message || 'Failed to load notifications.');
    } finally {
      if (isMountedRef.current && requestSeq === fetchSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [currentUser, isAdminRole, userIdentityKey]);

  useEffect(() => {
    fetchNotifications();
    return () => {
      fetchSeqRef.current += 1;
    };
  }, [fetchNotifications]);

  // Close dropdown on outside click or Escape key
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleKeyDown);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const handleMarkAsRead = async (id: string) => {
    if (pendingItemIds[id]) return;
    setError(null);

    if (currentUser.isPreview) {
      const nowIso = new Date().toISOString();
      setPersistentItems((prev) => {
        const next = prev.map((item) =>
          item.id === id ? { ...item, isRead: true, readAt: item.readAt || nowIso } : item
        );
        setUnreadCount(next.filter((item) => !item.isRead && !item.isDismissed).length);
        return next;
      });
      return;
    }

    const requestSeq = fetchSeqRef.current;
    setPendingItemIds((prev) => ({ ...prev, [id]: true }));
    try {
      const updated = await api.markNotificationRead(id);
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      setPersistentItems((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                isRead: updated.isRead,
                readAt: updated.readAt,
              }
            : item
        )
      );
      setUnreadCount(updated.unreadCount);
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const apiErr = err as ApiError;
      setError(apiErr?.message || 'Failed to mark notification as read.');
    } finally {
      if (isMountedRef.current) {
        setPendingItemIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }
  };

  const handleDismiss = async (id: string) => {
    if (pendingItemIds[id]) return;
    setError(null);

    if (currentUser.isPreview) {
      setPersistentItems((prev) => {
        const next = prev.filter((item) => item.id !== id);
        setUnreadCount(next.filter((item) => !item.isRead && !item.isDismissed).length);
        return next;
      });
      return;
    }

    const requestSeq = fetchSeqRef.current;
    setPendingItemIds((prev) => ({ ...prev, [id]: true }));
    try {
      const updated = await api.dismissNotification(id);
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      setPersistentItems((prev) => prev.filter((item) => item.id !== id));
      setUnreadCount(updated.unreadCount);
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const apiErr = err as ApiError;
      setError(apiErr?.message || 'Failed to dismiss notification.');
    } finally {
      if (isMountedRef.current) {
        setPendingItemIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    }
  };

  const handleMarkAllRead = async () => {
    if (isMarkingAll || unreadCount === 0) return;
    setError(null);

    if (currentUser.isPreview) {
      const nowIso = new Date().toISOString();
      setPersistentItems((prev) =>
        prev.map((item) => ({ ...item, isRead: true, readAt: item.readAt || nowIso }))
      );
      setUnreadCount(0);
      return;
    }

    const requestSeq = fetchSeqRef.current;
    setIsMarkingAll(true);
    try {
      const result = await api.markAllNotificationsRead();
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      const nowIso = new Date().toISOString();
      setPersistentItems((prev) =>
        prev.map((item) => ({
          ...item,
          isRead: true,
          readAt: item.readAt || nowIso,
        }))
      );
      setUnreadCount(result.unreadCount);
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const apiErr = err as ApiError;
      setError(apiErr?.message || 'Failed to mark all notifications as read.');
    } finally {
      if (isMountedRef.current) {
        setIsMarkingAll(false);
      }
    }
  };

  const handleActionClick = (actionUrl?: string | null) => {
    const tab = resolveInternalTabFromActionUrl(actionUrl);
    setIsOpen(false);
    if (tab && onNavigate) {
      onNavigate(tab);
    }
  };

  const hasAnyItems = persistentItems.length > 0 || (isAdminRole && attendanceAlerts.length > 0);

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => {
          const nextOpen = !isOpen;
          setIsOpen(nextOpen);
          if (nextOpen) {
            fetchNotifications();
          }
        }}
        className="relative p-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 rounded-lg transition-colors cursor-pointer border border-transparent hover:border-slate-800"
        title="Notifications"
        aria-label={
          totalBadgeCount > 0
            ? `Notifications (${totalBadgeCount} unread or active)`
            : 'Notifications'
        }
        aria-expanded={isOpen}
        aria-haspopup="dialog"
      >
        <Bell className="w-4 h-4" />
        {totalBadgeCount > 0 && (
          <span
            data-testid="notifications-badge"
            className="absolute -top-0.5 -right-0.5 flex min-w-[1rem] h-4 px-1 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-slate-950 ring-2 ring-slate-900"
          >
            {totalBadgeCount > 99 ? '99+' : totalBadgeCount}
          </span>
        )}
      </button>

      {isOpen && (
        <div
          role="dialog"
          aria-label="Notifications panel"
          className="absolute right-0 mt-2 w-80 sm:w-96 rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl z-50 overflow-hidden"
        >
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-950/70 gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs font-bold text-white uppercase tracking-wider truncate">
                Notifications
              </span>
              <span
                data-testid="notifications-unread-count"
                className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 shrink-0"
              >
                {unreadCount} unread
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={handleMarkAllRead}
                  disabled={isMarkingAll}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium text-indigo-300 hover:text-indigo-200 hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
                  title="Mark all notifications as read"
                >
                  <CheckCheck className="w-3.5 h-3.5" />
                  <span>Mark all read</span>
                </button>
              )}
              <button
                type="button"
                onClick={fetchNotifications}
                disabled={isLoading}
                className="text-slate-400 hover:text-slate-200 transition-colors p-1 rounded hover:bg-slate-800 cursor-pointer"
                title="Refresh notifications"
                aria-label="Refresh notifications"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Error banner */}
          {error && (
            <div className="px-4 py-2.5 text-xs text-rose-300 bg-rose-950/30 border-b border-rose-900/50">
              {error}
            </div>
          )}

          {/* Scrollable feed */}
          <div className="max-h-96 overflow-y-auto divide-y divide-slate-800/60">
            {isLoading && !hasAnyItems ? (
              <div className="p-6 text-center text-xs text-slate-400">Loading notifications...</div>
            ) : !hasAnyItems ? (
              <div className="p-8 text-center text-xs text-slate-400 space-y-1.5">
                <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                <div className="font-semibold text-slate-300">You&apos;re all caught up</div>
                <div className="text-[11px] text-slate-500">
                  {isAdminRole
                    ? 'No active notifications or attendance alerts.'
                    : 'No active notifications right now.'}
                </div>
              </div>
            ) : (
              <>
                {/* Persistent Notifications Section */}
                {persistentItems.length > 0 && (
                  <div>
                    {isAdminRole && attendanceAlerts.length > 0 && (
                      <div className="px-4 py-1.5 bg-slate-950/50 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-800/60">
                        Inbox ({persistentItems.length})
                      </div>
                    )}
                    <div className="divide-y divide-slate-800/60">
                      {persistentItems.map((item) => {
                        const isPending = Boolean(pendingItemIds[item.id]);
                        const navTab = resolveInternalTabFromActionUrl(item.actionUrl);

                        return (
                          <div
                            key={item.id}
                            data-testid={`notification-item-${item.id}`}
                            className={`p-3.5 transition-colors flex items-start gap-3 ${
                              item.isRead
                                ? 'bg-slate-900/40 hover:bg-slate-800/30'
                                : 'bg-indigo-950/20 hover:bg-indigo-950/35'
                            }`}
                          >
                            <div className="mt-0.5 flex-shrink-0">
                              {getPersistentSeverityIcon(item.severity)}
                            </div>
                            <div className="flex-1 min-w-0 space-y-1">
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  {!item.isRead && (
                                    <span
                                      className="w-1.5 h-1.5 rounded-full bg-indigo-400 shrink-0"
                                      aria-label="Unread"
                                    />
                                  )}
                                  <span
                                    className={`text-xs truncate ${
                                      item.isRead
                                        ? 'font-medium text-slate-300'
                                        : 'font-semibold text-slate-100'
                                    }`}
                                  >
                                    {item.title}
                                  </span>
                                </div>
                                <span
                                  className={`text-[9px] font-mono uppercase px-1.5 py-0.5 rounded border shrink-0 ${getSeverityBadgeClasses(
                                    item.severity
                                  )}`}
                                >
                                  {item.severity}
                                </span>
                              </div>

                              <p className="text-[11px] text-slate-400 leading-snug break-words">
                                {item.message}
                              </p>

                              <div className="flex items-center justify-between gap-2 pt-1">
                                <span className="text-[10px] font-mono text-slate-500">
                                  {formatNotificationTimestamp(item.createdAt)}
                                </span>
                                <div className="flex items-center gap-2">
                                  {navTab && onNavigate && (
                                    <button
                                      type="button"
                                      onClick={() => handleActionClick(item.actionUrl)}
                                      className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors cursor-pointer"
                                    >
                                      <span>Open</span>
                                      <ExternalLink className="w-3 h-3" />
                                    </button>
                                  )}
                                  {!item.isRead && (
                                    <button
                                      type="button"
                                      onClick={() => handleMarkAsRead(item.id)}
                                      disabled={isPending}
                                      className="inline-flex items-center gap-0.5 text-[11px] font-medium text-emerald-400 hover:text-emerald-300 disabled:opacity-50 transition-colors cursor-pointer"
                                      aria-label={`Mark "${item.title}" as read`}
                                    >
                                      <Check className="w-3 h-3" />
                                      <span>Read</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleDismiss(item.id)}
                                    disabled={isPending}
                                    className="inline-flex items-center gap-0.5 text-[11px] font-medium text-slate-400 hover:text-rose-300 disabled:opacity-50 transition-colors cursor-pointer"
                                    aria-label={`Dismiss "${item.title}"`}
                                  >
                                    <X className="w-3 h-3" />
                                    <span>Dismiss</span>
                                  </button>
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Preserved Admin Shift & Attendance Diagnostics Section */}
                {isAdminRole && attendanceAlerts.length > 0 && (
                  <div>
                    <div className="px-4 py-1.5 bg-slate-950/50 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-800/60">
                      Shift &amp; Attendance Alerts ({attendanceAlerts.length})
                    </div>
                    <div className="divide-y divide-slate-800/60">
                      {attendanceAlerts.map((item) => (
                        <div
                          key={item.id}
                          className="p-3.5 hover:bg-slate-800/40 transition-colors flex items-start gap-3"
                        >
                          <div className="mt-0.5 flex-shrink-0">
                            {getAttendanceAlertIcon(item.type, item.severity)}
                          </div>
                          <div className="flex-1 min-w-0 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-slate-200 truncate">
                                {item.title}
                              </span>
                              <span className="text-[10px] font-mono text-slate-500 flex-shrink-0">
                                {item.workDate}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-400 leading-snug">{item.message}</p>
                            {onNavigate && (
                              <button
                                type="button"
                                onClick={() => handleActionClick(item.actionUrl)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 hover:text-indigo-300 transition-colors mt-1 cursor-pointer"
                              >
                                <span>Review in Module</span>
                                <ExternalLink className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          <div className="px-4 py-2 bg-slate-950/80 border-t border-slate-800 text-[11px] text-slate-500 text-center">
            {isAdminRole
              ? 'Persistent notifications & tenant-isolated attendance alerts'
              : 'Your private in-app notifications'}
          </div>
        </div>
      )}
    </div>
  );
};
