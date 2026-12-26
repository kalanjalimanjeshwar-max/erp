// @vitest-environment happy-dom
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationsDropdown } from '../../src/client/components/notifications/NotificationsDropdown.tsx';
import { Header } from '../../src/client/components/layout/Header.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AdminNotificationItem,
  AuthUser,
  PersistentNotificationItem,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

const EMPLOYEE_USER: AuthUser = {
  id: '55555555-5555-4555-8555-555555555555',
  userId: '55555555-5555-4555-8555-555555555555',
  companyId: COMPANY_ID,
  email: 'jane@acme.test',
  fullName: 'Jane Employee',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

const ADMIN_USER: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '33333333-3333-4333-8333-333333333333',
  companyId: COMPANY_ID,
  email: 'admin@acme.test',
  fullName: 'Acme Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const SAMPLE_EMPLOYEE_NOTIFICATIONS: PersistentNotificationItem[] = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    companyId: COMPANY_ID,
    type: 'EMPLOYEE_UPDATE',
    severity: 'INFO',
    audience: 'TARGET_USER',
    title: 'Payslip Ready',
    message: 'Your December payslip is available to view.',
    actionUrl: '/self-service',
    status: 'ACTIVE',
    isRead: false,
    readAt: null,
    isDismissed: false,
    dismissedAt: null,
    createdAt: '2026-12-26T08:00:00.000Z',
    updatedAt: '2026-12-26T08:00:00.000Z',
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    companyId: COMPANY_ID,
    type: 'LEAVE_NOTICE',
    severity: 'WARN',
    audience: 'TARGET_USER',
    title: 'Shift Schedule Updated',
    message: 'Your shift schedule for next week has been updated.',
    actionUrl: '/attendance',
    status: 'ACTIVE',
    isRead: false,
    readAt: null,
    isDismissed: false,
    dismissedAt: null,
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:00:00.000Z',
  },
];

const SAMPLE_ADMIN_PERSISTENT: PersistentNotificationItem[] = [
  {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    companyId: COMPANY_ID,
    type: 'PAYROLL_MONTH_END_REMINDER',
    severity: 'WARN',
    audience: 'ADMIN_ONLY',
    title: 'Month-End Payroll Review Pending',
    message: 'December payroll period requires accounts and admin approval.',
    actionUrl: '/payroll',
    status: 'ACTIVE',
    isRead: false,
    readAt: null,
    isDismissed: false,
    dismissedAt: null,
    createdAt: '2026-12-26T07:00:00.000Z',
    updatedAt: '2026-12-26T07:00:00.000Z',
  },
];

const SAMPLE_ATTENDANCE_ALERTS: AdminNotificationItem[] = [
  {
    id: 'emp-01_INCOMPLETE_PUNCH_2026-12-26',
    companyId: COMPANY_ID,
    type: 'INCOMPLETE_PUNCH',
    severity: 'WARN',
    title: 'Missing Check-Out Punch',
    message: 'Jane Employee (EMP-001) checked in today without punching out.',
    employeeId: 'emp-01',
    employeeName: 'Jane Employee',
    employeeCode: 'EMP-001',
    workDate: '2026-12-26',
    actionUrl: '/attendance',
    createdAt: '2026-12-26T10:00:00.000Z',
  },
];

describe('Phase 12B Batch 1 — Unified NotificationsDropdown & Header UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the notification bell in Header for EMPLOYEE users and hides it when signed out', async () => {
    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: [],
      total: 0,
      unreadCount: 0,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const adminNotifSpy = vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
      items: [],
      total: 0,
    });

    const { rerender } = render(
      <Header
        currentUser={EMPLOYEE_USER}
        companyProfile={null}
        readiness={null}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Notifications/i })).toBeTruthy();
    });
    expect(adminNotifSpy).not.toHaveBeenCalled();

    rerender(
      <Header
        currentUser={null}
        companyProfile={null}
        readiness={null}
      />
    );
    expect(screen.queryByRole('button', { name: /Notifications/i })).toBeNull();
  });

  it('supports unread badge, mark-as-read, dismiss, and mark-all-as-read for EMPLOYEE without calling admin attendance endpoint', async () => {
    const getNotificationsSpy = vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: SAMPLE_EMPLOYEE_NOTIFICATIONS,
      total: 2,
      unreadCount: 2,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const getAdminNotificationsSpy = vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
      items: [],
      total: 0,
    });
    const markReadSpy = vi.spyOn(api, 'markNotificationRead').mockResolvedValue({
      id: SAMPLE_EMPLOYEE_NOTIFICATIONS[0].id,
      isRead: true,
      readAt: '2026-12-26T10:05:00.000Z',
      isDismissed: false,
      dismissedAt: null,
      unreadCount: 1,
    });
    const dismissSpy = vi.spyOn(api, 'dismissNotification').mockResolvedValue({
      id: SAMPLE_EMPLOYEE_NOTIFICATIONS[1].id,
      isRead: true,
      readAt: '2026-12-26T10:06:00.000Z',
      isDismissed: true,
      dismissedAt: '2026-12-26T10:06:00.000Z',
      unreadCount: 0,
    });

    const onNavigate = vi.fn();
    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} onNavigate={onNavigate} />);

    // Unread badge displays 2
    await waitFor(() => {
      expect(screen.getByTestId('notifications-badge').textContent).toBe('2');
    });
    expect(getNotificationsSpy).toHaveBeenCalled();
    expect(getAdminNotificationsSpy).not.toHaveBeenCalled();

    // Open dropdown
    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));

    await waitFor(() => {
      expect(screen.getByText('Payslip Ready')).toBeTruthy();
      expect(screen.getByText('Shift Schedule Updated')).toBeTruthy();
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('2 unread');
    });

    // Mark first notification read
    fireEvent.click(screen.getByRole('button', { name: /Mark "Payslip Ready" as read/i }));
    await waitFor(() => {
      expect(markReadSpy).toHaveBeenCalledWith(SAMPLE_EMPLOYEE_NOTIFICATIONS[0].id);
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('1 unread');
      expect(screen.getByTestId('notifications-badge').textContent).toBe('1');
    });

    // Dismiss second notification
    fireEvent.click(screen.getByRole('button', { name: /Dismiss "Shift Schedule Updated"/i }));
    await waitFor(() => {
      expect(dismissSpy).toHaveBeenCalledWith(SAMPLE_EMPLOYEE_NOTIFICATIONS[1].id);
      expect(screen.queryByText('Shift Schedule Updated')).toBeNull();
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('0 unread');
      expect(screen.queryByTestId('notifications-badge')).toBeNull();
    });
  });

  it('supports mark-all-read and clean empty state', async () => {
    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: SAMPLE_EMPLOYEE_NOTIFICATIONS,
      total: 2,
      unreadCount: 2,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const markAllSpy = vi.spyOn(api, 'markAllNotificationsRead').mockResolvedValue({
      markedReadCount: 2,
      unreadCount: 0,
    });

    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);

    await waitFor(() => {
      expect(screen.getByTestId('notifications-badge').textContent).toBe('2');
    });

    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));
    await waitFor(() => {
      expect(screen.getByText('Mark all read')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Mark all read'));
    await waitFor(() => {
      expect(markAllSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('0 unread');
      expect(screen.queryByTestId('notifications-badge')).toBeNull();
    });
  });

  it('shows persistent notifications AND preserves Admin shift & attendance alerts for ADMIN users', async () => {
    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: SAMPLE_ADMIN_PERSISTENT,
      total: 1,
      unreadCount: 1,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const adminAttSpy = vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
      items: SAMPLE_ATTENDANCE_ALERTS,
      total: 1,
    });

    const onNavigate = vi.fn();
    render(<NotificationsDropdown currentUser={ADMIN_USER} onNavigate={onNavigate} />);

    // Badge shows 1 unread persistent + 1 active attendance alert = 2
    await waitFor(() => {
      expect(screen.getByTestId('notifications-badge').textContent).toBe('2');
    });
    expect(adminAttSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));

    await waitFor(() => {
      expect(screen.getByText('Month-End Payroll Review Pending')).toBeTruthy();
      expect(screen.getByText('Missing Check-Out Punch')).toBeTruthy();
      expect(screen.getByText(/Shift & Attendance Alerts/i)).toBeTruthy();
    });

    // Click Open on persistent payroll alert
    fireEvent.click(screen.getByText('Open'));
    expect(onNavigate).toHaveBeenCalledWith('payroll');
  });

  it('synchronizes actionUrl navigation strictly with OPERATIONAL_TABS and blocks nonexistent legacy tabs', async () => {
    const mixedItems: PersistentNotificationItem[] = [
      {
        ...SAMPLE_ADMIN_PERSISTENT[0],
        id: '11111111-aaaa-4aaa-8aaa-111111111111',
        title: 'Valid COA Link',
        actionUrl: '/coa',
      },
      {
        ...SAMPLE_ADMIN_PERSISTENT[0],
        id: '22222222-aaaa-4aaa-8aaa-222222222222',
        title: 'Nonexistent Accounting Tab',
        actionUrl: '/accounting',
      },
      {
        ...SAMPLE_ADMIN_PERSISTENT[0],
        id: '33333333-aaaa-4aaa-8aaa-333333333333',
        title: 'Nonexistent Billing Tab',
        actionUrl: '/billing',
      },
      {
        ...SAMPLE_ADMIN_PERSISTENT[0],
        id: '44444444-aaaa-4aaa-8aaa-444444444444',
        title: 'Nonexistent Settings Tab',
        actionUrl: '/settings',
      },
    ];

    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: mixedItems,
      total: mixedItems.length,
      unreadCount: mixedItems.length,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({ items: [], total: 0 });

    const onNavigate = vi.fn();
    render(<NotificationsDropdown currentUser={ADMIN_USER} onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));

    await waitFor(() => {
      expect(screen.getByText('Valid COA Link')).toBeTruthy();
      expect(screen.getByText('Nonexistent Accounting Tab')).toBeTruthy();
      expect(screen.getByText('Nonexistent Billing Tab')).toBeTruthy();
      expect(screen.getByText('Nonexistent Settings Tab')).toBeTruthy();
    });

    // Only the valid OPERATIONAL_TABS item (/coa) renders an Open button
    const openButtons = screen.getAllByRole('button', { name: 'Open' });
    expect(openButtons).toHaveLength(1);
    fireEvent.click(openButtons[0]);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('coa');
  });

  it('ignores stale asynchronous fetch responses when a newer request resolves first', async () => {
    let resolveFirst!: (value: any) => void;
    let resolveSecond!: (value: any) => void;

    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const secondPromise = new Promise((resolve) => {
      resolveSecond = resolve;
    });

    const getNotificationsSpy = vi
      .spyOn(api, 'getNotifications')
      .mockImplementationOnce(() => firstPromise as any)
      .mockImplementationOnce(() => secondPromise as any);

    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);

    // Initial mount fires request #1; opening the dropdown immediately fires request #2
    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));
    await waitFor(() => {
      expect(getNotificationsSpy).toHaveBeenCalledTimes(2);
    });

    // Request #2 resolves FIRST with fresh data
    resolveSecond({
      items: [
        {
          ...SAMPLE_EMPLOYEE_NOTIFICATIONS[0],
          title: 'Fresh Notification',
        },
      ],
      total: 1,
      unreadCount: 1,
      limit: 25,
      offset: 0,
      hasMore: false,
    });

    await waitFor(() => {
      expect(screen.getByText('Fresh Notification')).toBeTruthy();
    });

    // Request #1 resolves LATER with stale data -> MUST NOT overwrite fresh state
    resolveFirst({
      items: [
        {
          ...SAMPLE_EMPLOYEE_NOTIFICATIONS[1],
          title: 'Stale Notification Must Be Ignored',
        },
      ],
      total: 1,
      unreadCount: 1,
      limit: 25,
      offset: 0,
      hasMore: false,
    });

    // Wait a tick and verify fresh data remains intact
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('Fresh Notification')).toBeTruthy();
    expect(screen.queryByText('Stale Notification Must Be Ignored')).toBeNull();
  });

  it('preserves preview-mode read and dismiss state across dropdown reopenings without live API calls', async () => {
    const previewAdmin: AuthUser = { ...ADMIN_USER, isPreview: true };
    const getNotifSpy = vi.spyOn(api, 'getNotifications');
    const getAdminNotifSpy = vi.spyOn(api, 'getAdminNotifications');
    const markReadSpy = vi.spyOn(api, 'markNotificationRead');
    const dismissSpy = vi.spyOn(api, 'dismissNotification');

    render(<NotificationsDropdown currentUser={previewAdmin} />);

    // Preview admin seeds 1 unread persistent notification + 2 attendance alerts = 3 total badge
    await waitFor(() => {
      expect(screen.getByTestId('notifications-badge').textContent).toBe('3');
    });

    // Open dropdown
    const bellButton = screen.getByRole('button', { name: /Notifications/i });
    fireEvent.click(bellButton);

    await waitFor(() => {
      expect(screen.getByText('Month-End Payroll Review Pending')).toBeTruthy();
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('1 unread');
    });

    // Mark unread preview notification as read -> unread drops to 0, badge drops to 2 (attendance alerts)
    fireEvent.click(
      screen.getByRole('button', { name: /Mark "Month-End Payroll Review Pending" as read/i })
    );
    await waitFor(() => {
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('0 unread');
      expect(screen.getByTestId('notifications-badge').textContent).toBe('2');
    });

    // Close and reopen dropdown -> read state MUST remain preserved (not re-seeded as unread)
    fireEvent.click(bellButton);
    fireEvent.click(bellButton);

    await waitFor(() => {
      expect(screen.getByText('Month-End Payroll Review Pending')).toBeTruthy();
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('0 unread');
      expect(
        screen.queryByRole('button', { name: /Mark "Month-End Payroll Review Pending" as read/i })
      ).toBeNull();
    });

    // Dismiss the preview notification -> removed from list
    fireEvent.click(
      screen.getByRole('button', { name: /Dismiss "Month-End Payroll Review Pending"/i })
    );
    await waitFor(() => {
      expect(screen.queryByText('Month-End Payroll Review Pending')).toBeNull();
    });

    // Close and reopen dropdown again -> dismissed state MUST remain preserved
    fireEvent.click(bellButton);
    fireEvent.click(bellButton);

    await waitFor(() => {
      expect(screen.queryByText('Month-End Payroll Review Pending')).toBeNull();
      expect(screen.getByTestId('notifications-unread-count').textContent).toBe('0 unread');
    });

    // Zero live network calls in preview mode
    expect(getNotifSpy).not.toHaveBeenCalled();
    expect(getAdminNotifSpy).not.toHaveBeenCalled();
    expect(markReadSpy).not.toHaveBeenCalled();
    expect(dismissSpy).not.toHaveBeenCalled();
  });

  it('supports Load More pagination without duplicating overlapping notification IDs', async () => {
    const page1Items = SAMPLE_EMPLOYEE_NOTIFICATIONS;
    const page2Items: PersistentNotificationItem[] = [
      // Overlapping duplicate ID from page 1 + one genuinely new item
      SAMPLE_EMPLOYEE_NOTIFICATIONS[1],
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        companyId: COMPANY_ID,
        type: 'EXPENSE_CLAIM_PAID',
        severity: 'INFO',
        audience: 'TARGET_USER',
        title: 'Expense Reimbursement Paid',
        message: 'Reimbursement payment for EXP-2026-0042 has been completed.',
        actionUrl: '/expenses',
        status: 'ACTIVE',
        isRead: true,
        readAt: '2026-12-26T07:30:00.000Z',
        isDismissed: false,
        dismissedAt: null,
        createdAt: '2026-12-26T07:00:00.000Z',
        updatedAt: '2026-12-26T07:00:00.000Z',
      },
    ];

    const getNotificationsSpy = vi
      .spyOn(api, 'getNotifications')
      .mockResolvedValueOnce({
        items: page1Items,
        total: 3,
        unreadCount: 2,
        limit: 25,
        offset: 0,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: page1Items,
        total: 3,
        unreadCount: 2,
        limit: 25,
        offset: 0,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: page2Items,
        total: 3,
        unreadCount: 2,
        limit: 25,
        offset: 2,
        hasMore: false,
      });

    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);
    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    await waitFor(() => {
      expect(screen.getByText('Expense Reimbursement Paid')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });

    // Overlapping item from page 2 was deduplicated (rendered once, not twice)
    expect(screen.getAllByText('Shift Schedule Updated')).toHaveLength(1);
    expect(getNotificationsSpy).toHaveBeenLastCalledWith({
      limit: 25,
      offset: 2,
    });
  });

  it('switches between All and Unread filters via unreadOnly API parameter', async () => {
    const getNotificationsSpy = vi
      .spyOn(api, 'getNotifications')
      .mockResolvedValueOnce({
        items: SAMPLE_EMPLOYEE_NOTIFICATIONS,
        total: 2,
        unreadCount: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        items: SAMPLE_EMPLOYEE_NOTIFICATIONS,
        total: 2,
        unreadCount: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        items: [SAMPLE_EMPLOYEE_NOTIFICATIONS[0]],
        total: 1,
        unreadCount: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        items: SAMPLE_EMPLOYEE_NOTIFICATIONS,
        total: 2,
        unreadCount: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      });

    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);
    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));

    await waitFor(() => {
      expect(screen.getByText('Shift Schedule Updated')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Unread' }));
    await waitFor(() => {
      expect(getNotificationsSpy).toHaveBeenCalledWith({
        limit: 25,
        offset: 0,
        unreadOnly: true,
      });
      expect(screen.getByText('Payslip Ready')).toBeTruthy();
      expect(screen.queryByText('Shift Schedule Updated')).toBeNull();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    await waitFor(() => {
      expect(screen.getByText('Shift Schedule Updated')).toBeTruthy();
    });
  });

  it('automatically marks unread notification as read on Open without blocking navigation even if mark-read fails', async () => {
    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: [SAMPLE_EMPLOYEE_NOTIFICATIONS[0]],
      total: 1,
      unreadCount: 1,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const markReadSpy = vi
      .spyOn(api, 'markNotificationRead')
      .mockRejectedValueOnce(new Error('Transient network error'));

    const onNavigate = vi.fn();
    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));

    // Navigation executes immediately and non-blockingly while best-effort mark-read fires
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('self-service');
    await waitFor(() => {
      expect(markReadSpy).toHaveBeenCalledWith(SAMPLE_EMPLOYEE_NOTIFICATIONS[0].id);
    });
  });

  it('restricts EMPLOYEE navigation strictly to employee-accessible tabs and blocks admin-only tabs', async () => {
    const mixedEmployeeItems: PersistentNotificationItem[] = [
      {
        ...SAMPLE_EMPLOYEE_NOTIFICATIONS[0],
        id: 'eeee1111-1111-4111-8111-111111111111',
        title: 'Leave Approved',
        actionUrl: '/leave',
      },
      {
        ...SAMPLE_EMPLOYEE_NOTIFICATIONS[0],
        id: 'eeee2222-2222-4222-8222-222222222222',
        title: 'Blocked Admin Users Link',
        actionUrl: '/users',
      },
      {
        ...SAMPLE_EMPLOYEE_NOTIFICATIONS[0],
        id: 'eeee3333-3333-4333-8333-333333333333',
        title: 'Blocked Backups Link',
        actionUrl: '/backups',
      },
      {
        ...SAMPLE_EMPLOYEE_NOTIFICATIONS[0],
        id: 'eeee4444-4444-4444-8444-444444444444',
        title: 'Blocked COA Link',
        actionUrl: '/coa',
      },
    ];

    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: mixedEmployeeItems,
      total: mixedEmployeeItems.length,
      unreadCount: mixedEmployeeItems.length,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const markReadSpy = vi.spyOn(api, 'markNotificationRead').mockResolvedValue({
      id: mixedEmployeeItems[0].id,
      isRead: true,
      readAt: '2026-12-26T10:10:00.000Z',
      isDismissed: false,
      dismissedAt: null,
      unreadCount: 3,
    });

    const onNavigate = vi.fn();
    render(<NotificationsDropdown currentUser={EMPLOYEE_USER} onNavigate={onNavigate} />);

    fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));
    await waitFor(() => {
      expect(screen.getByText('Leave Approved')).toBeTruthy();
      expect(screen.getByText('Blocked Admin Users Link')).toBeTruthy();
      expect(screen.getByText('Blocked Backups Link')).toBeTruthy();
      expect(screen.getByText('Blocked COA Link')).toBeTruthy();
    });

    // Only /leave renders an Open button for EMPLOYEE; admin-only tabs are hidden/blocked
    const openButtons = screen.getAllByRole('button', { name: 'Open' });
    expect(openButtons).toHaveLength(1);
    fireEvent.click(openButtons[0]);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('leave');
    await waitFor(() => {
      expect(markReadSpy).toHaveBeenCalledWith(mixedEmployeeItems[0].id);
    });
  });

  it('refreshes unread count on window focus and visibilitychange with throttling and skips preview mode', async () => {
    let nowMs = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    vi.spyOn(api, 'getNotifications').mockResolvedValue({
      items: [SAMPLE_EMPLOYEE_NOTIFICATIONS[0]],
      total: 1,
      unreadCount: 1,
      limit: 25,
      offset: 0,
      hasMore: false,
    });
    const unreadCountSpy = vi
      .spyOn(api, 'getUnreadNotificationCount')
      .mockResolvedValueOnce({ unreadCount: 4 })
      .mockResolvedValueOnce({ unreadCount: 6 });

    const { rerender } = render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);

    await waitFor(() => {
      expect(screen.getByTestId('notifications-badge').textContent).toBe('1');
    });

    // Immediate focus within throttle window -> skipped
    nowMs += 5_000;
    fireEvent(window, new Event('focus'));
    expect(unreadCountSpy).not.toHaveBeenCalled();

    // Focus after throttle window -> calls GET /api/notifications/unread-count and updates badge
    nowMs += 15_000;
    fireEvent(window, new Event('focus'));
    await waitFor(() => {
      expect(unreadCountSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('notifications-badge').textContent).toBe('4');
    });

    // Visibility change back to visible after throttle window -> updates badge again
    nowMs += 20_000;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => {
      expect(unreadCountSpy).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('notifications-badge').textContent).toBe('6');
    });

    // Preview mode must NEVER trigger live unread-count refreshes
    rerender(<NotificationsDropdown currentUser={{ ...EMPLOYEE_USER, isPreview: true }} />);
    nowMs += 30_000;
    fireEvent(window, new Event('focus'));
    expect(unreadCountSpy).toHaveBeenCalledTimes(2);

    dateNowSpy.mockRestore();
  });
});
