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
  BellRing,
} from 'lucide-react';
import { api, ApiError } from '../../services/api.ts';
import {
  OPERATIONAL_TABS,
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
} from '../../utils/authSessionState.ts';
import {
  AdminNotificationItem,
  AuthUser,
  NotificationSeverity,
  PersistentNotificationItem,
} from '../../../shared/types.ts';
import { PushNotificationControls } from './PushNotificationControls.tsx';

interface NotificationsDropdownProps {
  currentUser: AuthUser;
  onNavigate?: (tab: string) => void;
}

const ADMIN_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN']);

const ALLOWED_MODULE_TABS: ReadonlySet<string> = OPERATIONAL_TABS;

const EMPLOYEE_BASE_TABS: ReadonlySet<string> = new Set([
  'dashboard',
  'self-service',
  'my-profile',
  'attendance',
  'leave',
  'expenses',
  'payroll',
]);

export const NOTIFICATIONS_PAGE_SIZE = 25;
export const UNREAD_REFRESH_THROTTLE_MS = 15_000;

type NotificationFilterMode = 'ALL' | 'UNREAD';

export function resolveInternalTabFromActionUrl(
  actionUrl?: string | null,
  currentUser?: Pick<AuthUser, 'role' | 'effectivePermissions'> | null
): string | null {
  if (!actionUrl || !actionUrl.startsWith('/') || actionUrl.startsWith('//') || /[\r\n\0]/.test(actionUrl)) {
    return null;
  }
  const firstSegment = actionUrl.slice(1).split(/[/?#]/)[0]?.toLowerCase() || '';
  if (!ALLOWED_MODULE_TABS.has(firstSegment)) {
    return null;
  }

  if (!currentUser || ADMIN_ROLES.has(currentUser.role)) {
    if (currentUser && firstSegment === 'online-employees') {
      return canViewOnlineEmployees(currentUser as AuthUser) ? firstSegment : null;
    }
    if (currentUser && (firstSegment === 'biometric-branches' || firstSegment === 'biometric')) {
      return canViewMultiBranchBiometric(currentUser as AuthUser) ? firstSegment : null;
    }
    return firstSegment;
  }

  // Strictly restrict EMPLOYEE navigation to employee-accessible tabs (and explicitly permitted optional tabs)
  if (EMPLOYEE_BASE_TABS.has(firstSegment)) {
    return firstSegment;
  }
  if (firstSegment === 'quotations' && currentUser.effectivePermissions?.QUOTATION?.VIEW === true) {
    return firstSegment;
  }
  if (
    firstSegment === 'payments' &&
    currentUser.effectivePermissions?.PAYMENT_VOUCHER?.VIEW === true
  ) {
    return firstSegment;
  }
  return null;
}

function mergeUniqueNotifications(
  existing: PersistentNotificationItem[],
  incoming: PersistentNotificationItem[]
): PersistentNotificationItem[] {
  if (incoming.length === 0) return existing;
  const seenIds = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (!seenIds.has(item.id)) {
      seenIds.add(item.id);
      merged.push(item);
    }
  }
  return merged;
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
  const [showPushSettings, setShowPushSettings] = useState<boolean>(false);
  const [filterMode, setFilterMode] = useState<NotificationFilterMode>('ALL');
  const [persistentItems, setPersistentItems] = useState<PersistentNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [nextOffset, setNextOffset] = useState<number>(0);
  const [attendanceAlerts, setAttendanceAlerts] = useState<AdminNotificationItem[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [isMarkingAll, setIsMarkingAll] = useState<boolean>(false);
  const [pendingItemIds, setPendingItemIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef<boolean>(true);
  const fetchSeqRef = useRef<number>(0);
  const previewSeedKeyRef = useRef<string | null>(null);
  const lastUnreadRefreshAtRef = useRef<number>(0);

  const isAdminRole = ADMIN_ROLES.has(currentUser.role);
  const userIdentityKey = `${currentUser.companyId}:${currentUser.userId || currentUser.id}:${currentUser.role}:${currentUser.isPreview ? 'preview' : 'live'}`;
  const latestIdentityRef = useRef<string>(userIdentityKey);
  latestIdentityRef.current = userIdentityKey;

  const totalBadgeCount = unreadCount + (isAdminRole ? attendanceAlerts.length : 0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      fetchSeqRef.current += 1;
    };
  }, []);

  const fetchNotifications = useCallback(
    async (overrideFilter?: NotificationFilterMode) => {
      const activeFilter = overrideFilter ?? filterMode;
      const requestSeq = ++fetchSeqRef.current;
      lastUnreadRefreshAtRef.current = Date.now();

      if (currentUser.isPreview) {
        // Seed preview notifications once per preview identity; preserve read/dismiss state across reopenings
        if (previewSeedKeyRef.current !== userIdentityKey) {
          previewSeedKeyRef.current = userIdentityKey;
          const previewPersistent = buildPreviewPersistentNotifications(currentUser);
          setPersistentItems(previewPersistent);
          setUnreadCount(previewPersistent.filter((item) => !item.isRead && !item.isDismissed).length);
          setAttendanceAlerts(buildPreviewAdminAttendanceAlerts(currentUser));
        }
        setHasMore(false);
        setNextOffset(0);
        setError(null);
        setIsLoading(false);
        return;
      }

      previewSeedKeyRef.current = null;
      setIsLoading(true);
      setIsLoadingMore(false);
      setError(null);
      const listParams = {
        limit: NOTIFICATIONS_PAGE_SIZE,
        offset: 0,
        ...(activeFilter === 'UNREAD' ? { unreadOnly: true } : {}),
      };

      try {
        if (isAdminRole) {
          const [persistentResult, attendanceResult] = await Promise.allSettled([
            api.getNotifications(listParams),
            api.getAdminNotifications(),
          ]);

          if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
            return;
          }

          const errors: string[] = [];

          if (persistentResult.status === 'fulfilled') {
            const loadedItems = persistentResult.value.items || [];
            setPersistentItems(loadedItems);
            setUnreadCount(persistentResult.value.unreadCount ?? 0);
            setHasMore(Boolean(persistentResult.value.hasMore));
            setNextOffset((persistentResult.value.offset ?? 0) + loadedItems.length);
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
          const persistentRes = await api.getNotifications(listParams);
          if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
            return;
          }
          const loadedItems = persistentRes.items || [];
          setPersistentItems(loadedItems);
          setUnreadCount(persistentRes.unreadCount ?? 0);
          setHasMore(Boolean(persistentRes.hasMore));
          setNextOffset((persistentRes.offset ?? 0) + loadedItems.length);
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
    },
    [currentUser, filterMode, isAdminRole, userIdentityKey]
  );

  useEffect(() => {
    fetchNotifications();
    return () => {
      fetchSeqRef.current += 1;
    };
  }, [fetchNotifications]);

  // Throttled lightweight unread-count refresh on window focus / tab visibility return (skipped in preview mode)
  const refreshUnreadCountThrottled = useCallback(async () => {
    if (currentUser.isPreview) {
      return;
    }
    const now = Date.now();
    if (now - lastUnreadRefreshAtRef.current < UNREAD_REFRESH_THROTTLE_MS) {
      return;
    }
    lastUnreadRefreshAtRef.current = now;
    const identityAtRequest = latestIdentityRef.current;

    try {
      const res = await api.getUnreadNotificationCount();
      if (
        isMountedRef.current &&
        latestIdentityRef.current === identityAtRequest &&
        typeof res?.unreadCount === 'number'
      ) {
        setUnreadCount(res.unreadCount);
      }
    } catch {
      // Best-effort background refresh must never disrupt active UI workflows
    }
  }, [currentUser.isPreview]);

  useEffect(() => {
    if (currentUser.isPreview || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const handleWindowFocus = () => {
      void refreshUnreadCountThrottled();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshUnreadCountThrottled();
      }
    };

    window.addEventListener('focus', handleWindowFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('focus', handleWindowFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [currentUser.isPreview, refreshUnreadCountThrottled]);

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

  const handleFilterChange = (nextFilter: NotificationFilterMode) => {
    if (nextFilter === filterMode) return;
    setFilterMode(nextFilter);
  };

  const handleLoadMore = async () => {
    if (currentUser.isPreview || isLoading || isLoadingMore || !hasMore) {
      return;
    }

    const requestSeq = fetchSeqRef.current;
    const offsetToFetch = nextOffset;
    setIsLoadingMore(true);
    setError(null);
    try {
      const res = await api.getNotifications({
        limit: NOTIFICATIONS_PAGE_SIZE,
        offset: offsetToFetch,
        ...(filterMode === 'UNREAD' ? { unreadOnly: true } : {}),
      });
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      const incoming = res.items || [];
      setPersistentItems((prev) => mergeUniqueNotifications(prev, incoming));
      setUnreadCount(res.unreadCount ?? unreadCount);
      setHasMore(Boolean(res.hasMore));
      setNextOffset(offsetToFetch + incoming.length);
    } catch (err: unknown) {
      if (!isMountedRef.current || requestSeq !== fetchSeqRef.current) {
        return;
      }
      const apiErr = err as ApiError;
      setError(apiErr?.message || 'Failed to load more notifications.');
    } finally {
      if (isMountedRef.current && requestSeq === fetchSeqRef.current) {
        setIsLoadingMore(false);
      }
    }
  };

  const handleMarkAsRead = async (id: string, options?: { silent?: boolean }) => {
    if (pendingItemIds[id]) return;
    if (!options?.silent) {
      setError(null);
    }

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
      setPersistentItems((prev) => {
        if (filterMode === 'UNREAD') {
          return prev.filter((item) => item.id !== id);
        }
        return prev.map((item) =>
          item.id === id
            ? {
                ...item,
                isRead: updated.isRead,
                readAt: updated.readAt,
              }
            : item
        );
      });
      if (filterMode === 'UNREAD') {
        setNextOffset((prev) => Math.max(0, prev - 1));
      }
      setUnreadCount(updated.unreadCount);
    } catch (err: unknown) {
      if (!isMountedRef.current || options?.silent) return;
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
      setNextOffset((prev) => Math.max(0, prev - 1));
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
      if (filterMode === 'UNREAD') {
        setPersistentItems([]);
        setHasMore(false);
        setNextOffset(0);
      } else {
        setPersistentItems((prev) =>
          prev.map((item) => ({
            ...item,
            isRead: true,
            readAt: item.readAt || nowIso,
          }))
        );
      }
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
    const tab = resolveInternalTabFromActionUrl(actionUrl, currentUser);
    setIsOpen(false);
    if (tab && onNavigate) {
      onNavigate(tab);
    }
  };

  const handlePersistentActionClick = (item: PersistentNotificationItem) => {
    const tab = resolveInternalTabFromActionUrl(item.actionUrl, currentUser);
    if (!item.isRead) {
      // Best-effort, non-blocking auto mark-as-read when opening a notification
      void handleMarkAsRead(item.id, { silent: true });
    }
    setIsOpen(false);
    if (tab && onNavigate) {
      onNavigate(tab);
    }
  };

  const displayedPersistentItems = currentUser.isPreview && filterMode === 'UNREAD'
    ? persistentItems.filter((item) => !item.isRead && !item.isDismissed)
    : persistentItems;

  const hasAnyItems =
    displayedPersistentItems.length > 0 || (isAdminRole && attendanceAlerts.length > 0);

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
          className="absolute right-0 mt-2 w-[min(24rem,calc(100vw-1.5rem))] sm:w-96 rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl z-50 overflow-hidden"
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
                onClick={() => fetchNotifications()}
                disabled={isLoading}
                className="text-slate-400 hover:text-slate-200 transition-colors p-1 rounded hover:bg-slate-800 cursor-pointer"
                title="Refresh notifications"
                aria-label="Refresh notifications"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* All / Unread Filter Bar + Device Push Alerts Toggle */}
          <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-800/80 bg-slate-950/40">
            <div role="tablist" aria-label="Filter notifications" className="flex items-center gap-1">
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'ALL'}
                onClick={() => handleFilterChange('ALL')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  filterMode === 'ALL'
                    ? 'bg-indigo-600/30 text-indigo-200 border border-indigo-500/40'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
                }`}
              >
                All
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'UNREAD'}
                onClick={() => handleFilterChange('UNREAD')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  filterMode === 'UNREAD'
                    ? 'bg-indigo-600/30 text-indigo-200 border border-indigo-500/40'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60 border border-transparent'
                }`}
              >
                Unread
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowPushSettings((prev) => !prev)}
              aria-expanded={showPushSettings}
              aria-controls="push-notification-controls-panel"
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer border ${
                showPushSettings
                  ? 'bg-indigo-600/30 text-indigo-200 border-indigo-500/40'
                  : 'text-slate-300 hover:text-white hover:bg-slate-800/70 border-slate-800'
              }`}
              title="Manage push notifications on this device"
            >
              <BellRing className="w-3 h-3" />
              <span>Push Alerts</span>
            </button>
          </div>

          {showPushSettings && <PushNotificationControls currentUser={currentUser} />}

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
                  {filterMode === 'UNREAD'
                    ? 'No unread notifications right now.'
                    : isAdminRole
                      ? 'No active notifications or attendance alerts.'
                      : 'No active notifications right now.'}
                </div>
              </div>
            ) : (
              <>
                {/* Persistent Notifications Section */}
                {displayedPersistentItems.length > 0 && (
                  <div>
                    {isAdminRole && attendanceAlerts.length > 0 && (
                      <div className="px-4 py-1.5 bg-slate-950/50 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-800/60">
                        Inbox ({displayedPersistentItems.length})
                      </div>
                    )}
                    <div className="divide-y divide-slate-800/60">
                      {displayedPersistentItems.map((item) => {
                        const isPending = Boolean(pendingItemIds[item.id]);
                        const navTab = resolveInternalTabFromActionUrl(item.actionUrl, currentUser);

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
                                      onClick={() => handlePersistentActionClick(item)}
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

                    {/* Pagination Load More */}
                    {hasMore && !currentUser.isPreview && (
                      <div className="p-2.5 text-center border-t border-slate-800/60 bg-slate-950/30">
                        <button
                          type="button"
                          onClick={handleLoadMore}
                          disabled={isLoadingMore}
                          className="w-full py-1.5 px-3 rounded-lg text-[11px] font-medium text-indigo-300 hover:text-indigo-200 hover:bg-slate-800/70 disabled:opacity-50 transition-colors cursor-pointer"
                        >
                          {isLoadingMore ? 'Loading more...' : 'Load more'}
                        </button>
                      </div>
                    )}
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
