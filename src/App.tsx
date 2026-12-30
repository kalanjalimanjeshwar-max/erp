import React, { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { ErrorBoundary } from './client/components/common/ErrorBoundary.tsx';
import { AppLayout } from './client/components/layout/AppLayout.tsx';
import { LoginPage } from './client/pages/LoginPage.tsx';
import { DashboardPage } from './client/pages/DashboardPage.tsx';
import { DatabaseUnavailablePage } from './client/pages/DatabaseUnavailablePage.tsx';
import { Receipt } from 'lucide-react';

const SetupWizardPage = lazy(() =>
  import('./client/pages/SetupWizardPage.tsx').then((m) => ({ default: m.SetupWizardPage }))
);
const SystemHealthPage = lazy(() =>
  import('./client/pages/SystemHealthPage.tsx').then((m) => ({ default: m.SystemHealthPage }))
);
const ModulesOverviewPage = lazy(() =>
  import('./client/pages/ModulesOverviewPage.tsx').then((m) => ({ default: m.ModulesOverviewPage }))
);
const UserAdminPage = lazy(() =>
  import('./client/pages/UserAdminPage.tsx').then((m) => ({ default: m.UserAdminPage }))
);
const CompanyAdminPage = lazy(() =>
  import('./client/pages/CompanyAdminPage.tsx').then((m) => ({ default: m.CompanyAdminPage }))
);
const BackupManagementPage = lazy(() =>
  import('./client/pages/BackupManagementPage.tsx').then((m) => ({ default: m.BackupManagementPage }))
);
const PermissionMatrixPage = lazy(() =>
  import('./client/pages/PermissionMatrixPage.tsx').then((m) => ({ default: m.PermissionMatrixPage }))
);
const AuditLogPage = lazy(() =>
  import('./client/pages/AuditLogPage.tsx').then((m) => ({ default: m.AuditLogPage }))
);
const ChartOfAccountsPage = lazy(() =>
  import('./client/pages/ChartOfAccountsPage.tsx').then((m) => ({ default: m.ChartOfAccountsPage }))
);
const ContraEntriesPage = lazy(() =>
  import('./client/pages/ContraEntriesPage.tsx').then((m) => ({ default: m.ContraEntriesPage }))
);
const JournalEntriesPage = lazy(() =>
  import('./client/pages/JournalEntriesPage.tsx').then((m) => ({ default: m.JournalEntriesPage }))
);
const FinancialReportsPage = lazy(() =>
  import('./client/pages/FinancialReportsPage.tsx').then((m) => ({ default: m.FinancialReportsPage }))
);
const FiscalPeriodsPage = lazy(() =>
  import('./client/pages/FiscalPeriodsPage.tsx').then((m) => ({ default: m.FiscalPeriodsPage }))
);
const CustomersPage = lazy(() =>
  import('./client/pages/CustomersPage.tsx').then((m) => ({ default: m.CustomersPage }))
);
const QuotationsPage = lazy(() =>
  import('./client/pages/QuotationsPage.tsx').then((m) => ({ default: m.QuotationsPage }))
);
const InvoicesPage = lazy(() =>
  import('./client/pages/InvoicesPage.tsx').then((m) => ({ default: m.InvoicesPage }))
);
const ReceiptsPage = lazy(() =>
  import('./client/pages/ReceiptsPage.tsx').then((m) => ({ default: m.ReceiptsPage }))
);
const PaymentVouchersPage = lazy(() =>
  import('./client/pages/PaymentVouchersPage.tsx').then((m) => ({ default: m.PaymentVouchersPage }))
);
const AdvanceAllocationsPage = lazy(() =>
  import('./client/pages/AdvanceAllocationsPage.tsx').then((m) => ({
    default: m.AdvanceAllocationsPage,
  }))
);
const EmployeesPage = lazy(() =>
  import('./client/pages/EmployeesPage.tsx').then((m) => ({ default: m.EmployeesPage }))
);
const DepartmentsPage = lazy(() =>
  import('./client/pages/DepartmentsPage.tsx').then((m) => ({ default: m.DepartmentsPage }))
);
const AttendancePage = lazy(() =>
  import('./client/pages/AttendancePage.tsx').then((m) => ({ default: m.AttendancePage }))
);
const BiometricDevicesPage = lazy(() =>
  import('./client/pages/BiometricDevicesPage.tsx').then((m) => ({ default: m.BiometricDevicesPage }))
);
const OnlineEmployeesPage = lazy(() =>
  import('./client/pages/OnlineEmployeesPage.tsx').then((m) => ({ default: m.OnlineEmployeesPage }))
);
const MultiBranchBiometricPage = lazy(() =>
  import('./client/pages/MultiBranchBiometricPage.tsx').then((m) => ({
    default: m.MultiBranchBiometricPage,
  }))
);
const LeavePage = lazy(() =>
  import('./client/pages/LeavePage.tsx').then((m) => ({ default: m.LeavePage }))
);
const PayrollPage = lazy(() =>
  import('./client/pages/PayrollPage.tsx').then((m) => ({ default: m.PayrollPage }))
);
const EmployeeSelfServicePage = lazy(() =>
  import('./client/pages/EmployeeSelfServicePage.tsx').then((m) => ({ default: m.EmployeeSelfServicePage }))
);
const ExpenseModuleView = lazy(() =>
  import('./client/components/expenses/ExpenseModuleView.tsx').then((m) => ({ default: m.ExpenseModuleView }))
);
import { AccessDenied } from './client/components/common/AccessDenied.tsx';
import { DatabaseDisconnectedNotice } from './client/components/common/DatabaseDisconnectedNotice.tsx';
import { LoadingSpinner } from './client/components/common/LoadingSpinner.tsx';
import { OfflineIndicator } from './client/pwa/OfflineIndicator.tsx';
import { purgeServiceWorkerCaches } from './client/pwa/registerSw.ts';
import {
  cleanupCurrentDevicePushOnAccountSwitch,
  cleanupCurrentDevicePushOnLogout,
} from './client/pwa/pushLifecycle.ts';
import { syncExistingWebPushSubscriptionIfGranted } from './client/pwa/webPushClient.ts';
import { resolveInternalTabFromActionUrl } from './client/components/notifications/NotificationsDropdown.tsx';
import { api, ApiError } from './client/services/api.ts';
import {
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
  formatHashForTab,
  isOperationalTab,
  parseTabFromHash,
  resolveInitialSessionState,
  resolvePaymentVoucherAccessState,
  resolvePostLoginState,
  resolvePostLogoutState,
} from './client/utils/authSessionState.ts';
import {
  SetupStatusResponse,
  DatabaseReadiness,
  AuthUser,
  CompanyProfile,
  LoginResponse,
  InvoiceItem,
} from './shared/types.ts';

export default function App() {
  const initialHashTab =
    typeof window !== 'undefined' ? parseTabFromHash(window.location.hash) : null;
  const [currentTab, setCurrentTabState] = useState<string>(initialHashTab || 'dashboard');
  const requestedTabRef = useRef<string | null>(initialHashTab);
  const [statementLedgerId, setStatementLedgerId] = useState<string | null>(null);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [receiptTargetInvoice, setReceiptTargetInvoice] = useState<InvoiceItem | null>(null);
  const [targetJournalVoucherNumber, setTargetJournalVoucherNumber] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [companyProfile, setCompanyProfile] = useState<CompanyProfile | null>(null);
  const [setupStatus, setSetupStatus] = useState<SetupStatusResponse | null>(null);
  const [dbReadiness, setDbReadiness] = useState<DatabaseReadiness | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(true);
  const [isPermissionsLoading, setIsPermissionsLoading] = useState<boolean>(false);
  const [permissionsHydrationFinishedKey, setPermissionsHydrationFinishedKey] = useState<string | null>(null);
  const [isHealthLoading, setIsHealthLoading] = useState<boolean>(false);
  const [isRetryingConnection, setIsRetryingConnection] = useState<boolean>(false);
  const [sessionExpiredMessage, setSessionExpiredMessage] = useState<string | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const isLoggingOutRef = useRef<boolean>(false);
  const sessionEpochRef = useRef<number>(0);
  const permissionRequestSeqRef = useRef<number>(0);
  const activePermissionRequestIdsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const beginPermissionRequest = useCallback((): number => {
    const reqId = ++permissionRequestSeqRef.current;
    activePermissionRequestIdsRef.current.add(reqId);
    if (isMountedRef.current) {
      setIsPermissionsLoading(true);
    }
    return reqId;
  }, []);

  const endPermissionRequest = useCallback((reqId: number) => {
    const removed = activePermissionRequestIdsRef.current.delete(reqId);
    if (reqId === permissionRequestSeqRef.current) {
      for (const activeId of Array.from(activePermissionRequestIdsRef.current)) {
        if (activeId < reqId) {
          activePermissionRequestIdsRef.current.delete(activeId);
        }
      }
    }
    if (removed && isMountedRef.current) {
      setIsPermissionsLoading(activePermissionRequestIdsRef.current.size > 0);
    }
  }, []);

  const advanceSessionEpoch = useCallback(
    (options?: { resetHydrationFinished?: boolean }): number => {
      const nextEpoch = ++sessionEpochRef.current;
      activePermissionRequestIdsRef.current.clear();
      if (isMountedRef.current) {
        setIsPermissionsLoading(false);
        setIsHealthLoading(false);
        if (options?.resetHydrationFinished !== false) {
          setPermissionsHydrationFinishedKey(null);
        }
      }
      return nextEpoch;
    },
    []
  );

  const setCurrentTab = useCallback((next: string | ((prev: string) => string)) => {
    setCurrentTabState((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      if (isOperationalTab(resolved)) {
        requestedTabRef.current = resolved;
        if (typeof window !== 'undefined') {
          const nextHash = formatHashForTab(resolved);
          if (window.location.hash !== nextHash) {
            window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
          }
        }
      }
      return resolved;
    });
  }, []);

  const currentUserRef = useRef<AuthUser | null>(currentUser);
  currentUserRef.current = currentUser;

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const handleHashChange = () => {
      const hashTab = parseTabFromHash(window.location.hash);
      const activeUser = currentUserRef.current;
      if (hashTab && activeUser) {
        const permittedTab = resolveInternalTabFromActionUrl(`/${hashTab}`, activeUser);
        if (permittedTab) {
          setCurrentTab(permittedTab);
        }
      }
    };

    const handleSwMessage = (event: MessageEvent) => {
      const payload =
        event && event.data && typeof event.data === 'object'
          ? (event.data as Record<string, unknown>)
          : null;
      if (!payload || typeof payload.type !== 'string') {
        return;
      }

      const activeUser = currentUserRef.current;
      if (!activeUser) {
        return;
      }

      if (payload.type === 'COREERP_NOTIFICATION_CLICK') {
        const rawTab = typeof payload.tab === 'string' ? payload.tab : null;
        const rawUrl = typeof payload.url === 'string' ? payload.url : null;
        const candidatePath = rawTab
          ? `/${rawTab.replace(/^\/+/, '')}`
          : rawUrl && rawUrl.startsWith('/#/')
            ? `/${rawUrl.slice(3)}`
            : rawUrl;
        const permittedTab = resolveInternalTabFromActionUrl(candidatePath, activeUser);
        if (permittedTab) {
          setCurrentTab(permittedTab);
        }
        return;
      }

      if (payload.type === 'COREERP_PUSH_SUBSCRIPTION_CHANGED' && !activeUser.isPreview) {
        void syncExistingWebPushSubscriptionIfGranted();
      }
    };

    window.addEventListener('hashchange', handleHashChange);
    const swContainer =
      typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;
    swContainer?.addEventListener?.('message', handleSwMessage);

    return () => {
      window.removeEventListener('hashchange', handleHashChange);
      swContainer?.removeEventListener?.('message', handleSwMessage);
    };
  }, [setCurrentTab]);

  const refreshDiagnostics = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    setIsHealthLoading(true);
    try {
      const [readinessRes, setupRes] = await Promise.allSettled([
        api.getReadiness(),
        api.getSetupStatus(),
      ]);
      if (!isMountedRef.current || epoch !== sessionEpochRef.current) return;
      if (readinessRes.status === 'fulfilled') {
        setDbReadiness(readinessRes.value.checks.postgres);
      }
      if (setupRes.status === 'fulfilled') {
        setSetupStatus(setupRes.value);
      }
    } finally {
      if (isMountedRef.current && epoch === sessionEpochRef.current) {
        setIsHealthLoading(false);
      }
    }
  }, []);

  // Initial session restoration and system bootstrap probe
  const initializeApp = useCallback(async () => {
    isLoggingOutRef.current = false;
    const epoch = advanceSessionEpoch();
    setIsInitializing(true);
    try {
      const [readinessRes, setupRes, authRes] = await Promise.allSettled([
        api.getReadiness(),
        api.getSetupStatus(),
        api.getMe(),
      ]);

      if (!isMountedRef.current || epoch !== sessionEpochRef.current) {
        return;
      }

      const readiness =
        readinessRes.status === 'fulfilled' ? readinessRes.value.checks.postgres : null;
      const setup = setupRes.status === 'fulfilled' ? setupRes.value : null;
      if (setup) {
        setSetupStatus(setup);
      }

      const authProbe =
        authRes.status === 'fulfilled'
          ? { ok: true as const, user: authRes.value.user, company: authRes.value.company }
          : {
              ok: false as const,
              errorCode: authRes.reason instanceof ApiError ? authRes.reason.code : undefined,
              errorMessage: authRes.reason instanceof ApiError ? authRes.reason.message : undefined,
            };

      const requestedTab =
        (typeof window !== 'undefined' ? parseTabFromHash(window.location.hash) : null) ||
        requestedTabRef.current;

      const resolved = resolveInitialSessionState({
        auth: authProbe,
        readiness,
        setupStatus: setup,
        requestedTab,
      });

      setDbReadiness(resolved.dbReadiness);
      setCurrentUser(resolved.currentUser);
      setCompanyProfile(resolved.companyProfile);
      setSessionExpiredMessage(resolved.sessionExpiredMessage);
      setCurrentTab(resolved.activeTab);
    } finally {
      if (isMountedRef.current && epoch === sessionEpochRef.current) {
        setIsInitializing(false);
      }
    }
  }, [advanceSessionEpoch, setCurrentTab]);

  useEffect(() => {
    initializeApp();
  }, [initializeApp]);

  const handleRetryConnection = async () => {
    setIsRetryingConnection(true);
    await initializeApp();
    if (isMountedRef.current) {
      setIsRetryingConnection(false);
    }
  };

  const refreshCurrentUserSession = useCallback(async () => {
    if (!currentUser || currentUser.isPreview || isLoggingOutRef.current) return;
    const targetHydrationKey = `${currentUser.id}:${currentUser.tokenVersion}`;
    const targetNeedsHydration =
      !currentUser.isPreview &&
      currentUser.role !== 'SUPER_ADMIN' &&
      currentUser.effectivePermissions?.PAYMENT_VOUCHER?.VIEW === undefined;
    const epoch = sessionEpochRef.current;
    const reqId = beginPermissionRequest();
    try {
      const me = await api.getMe();
      if (
        !isMountedRef.current ||
        isLoggingOutRef.current ||
        epoch !== sessionEpochRef.current ||
        reqId !== permissionRequestSeqRef.current
      ) {
        return;
      }
      if (me.user && !me.user.isPreview && me.user.role !== 'SUPER_ADMIN') {
        setPermissionsHydrationFinishedKey(`${me.user.id}:${me.user.tokenVersion}`);
      }
      setCurrentUser(me.user);
      setCompanyProfile(me.company);
    } catch {
      // Fail closed: do not grant permissions if refresh fails, and ensure an
      // overlapping refresh failure cannot strand isAwaitingPermissionHydration.
      if (
        isMountedRef.current &&
        !isLoggingOutRef.current &&
        epoch === sessionEpochRef.current &&
        reqId === permissionRequestSeqRef.current &&
        targetNeedsHydration
      ) {
        setPermissionsHydrationFinishedKey(targetHydrationKey);
      }
    } finally {
      endPermissionRequest(reqId);
    }
  }, [currentUser, beginPermissionRequest, endPermissionRequest]);

  const needsPermissionHydration = Boolean(
    currentUser &&
      !currentUser.isPreview &&
      currentUser.role !== 'SUPER_ADMIN' &&
      currentUser.effectivePermissions?.PAYMENT_VOUCHER?.VIEW === undefined
  );
  const permissionHydrationKey = currentUser
    ? `${currentUser.id}:${currentUser.tokenVersion}`
    : null;
  const isAwaitingPermissionHydration = Boolean(
    needsPermissionHydration &&
      permissionHydrationKey &&
      permissionsHydrationFinishedKey !== permissionHydrationKey
  );

  useEffect(() => {
    if (!currentUser) {
      setPermissionsHydrationFinishedKey(null);
      return;
    }
    if (isLoggingOutRef.current) {
      return;
    }
    if (!needsPermissionHydration || !permissionHydrationKey) {
      return;
    }
    if (permissionsHydrationFinishedKey === permissionHydrationKey) {
      return;
    }

    let disposed = false;
    const epoch = sessionEpochRef.current;
    const reqId = beginPermissionRequest();

    api
      .getMe()
      .then((me) => {
        if (
          disposed ||
          !isMountedRef.current ||
          isLoggingOutRef.current ||
          epoch !== sessionEpochRef.current ||
          reqId !== permissionRequestSeqRef.current
        ) {
          return;
        }
        const resolvedKey = me.user
          ? `${me.user.id}:${me.user.tokenVersion}`
          : permissionHydrationKey;
        setPermissionsHydrationFinishedKey(resolvedKey);
        setCurrentUser(me.user);
        setCompanyProfile(me.company);
        endPermissionRequest(reqId);
      })
      .catch(() => {
        // Fail closed: keep missing permissions ungranted if hydration fails
        if (
          disposed ||
          !isMountedRef.current ||
          isLoggingOutRef.current ||
          epoch !== sessionEpochRef.current ||
          reqId !== permissionRequestSeqRef.current
        ) {
          return;
        }
        setPermissionsHydrationFinishedKey(permissionHydrationKey);
        endPermissionRequest(reqId);
      })
      .finally(() => {
        endPermissionRequest(reqId);
      });

    return () => {
      disposed = true;
      endPermissionRequest(reqId);
    };
  }, [
    currentUser,
    needsPermissionHydration,
    permissionHydrationKey,
    permissionsHydrationFinishedKey,
    beginPermissionRequest,
    endPermissionRequest,
  ]);

  const handleLoginSuccess = (data: LoginResponse) => {
    isLoggingOutRef.current = false;
    const isDifferentAccount =
      Boolean(currentUser) &&
      (currentUser!.id !== data.user.id || currentUser!.companyId !== data.user.companyId);
    if (isDifferentAccount) {
      void purgeServiceWorkerCaches();
    }
    // On any fresh interactive login (including after an expired prior session on a shared device),
    // clear any lingering browser push subscription so the previous account never stays bound.
    if (!data.user.isPreview || isDifferentAccount) {
      void cleanupCurrentDevicePushOnAccountSwitch();
    }
    advanceSessionEpoch();
    setIsInitializing(false);
    const resolved = resolvePostLoginState({
      data,
      currentReadiness: dbReadiness,
      requestedTab: requestedTabRef.current,
    });
    setCurrentUser(resolved.currentUser);
    setCompanyProfile(resolved.companyProfile);
    setDbReadiness(resolved.dbReadiness);
    setSessionExpiredMessage(resolved.sessionExpiredMessage);
    setCurrentTab(resolved.activeTab);

    if (!data.user.isPreview) {
      void refreshDiagnostics();
    }
  };

  const handleSwitchPreviewUser = useCallback(
    (nextPreviewUser: AuthUser) => {
      isLoggingOutRef.current = false;
      void purgeServiceWorkerCaches();
      advanceSessionEpoch();
      setIsInitializing(false);
      setCurrentUser(nextPreviewUser);
    },
    [advanceSessionEpoch]
  );

  const handleLogout = async () => {
    const wasPreview = Boolean(currentUser?.isPreview);
    isLoggingOutRef.current = true;
    const logoutEpoch = advanceSessionEpoch({ resetHydrationFinished: false });
    try {
      if (!wasPreview) {
        const pushCleanup = await cleanupCurrentDevicePushOnLogout((identifier) =>
          api.deletePushSubscription(identifier)
        );
        if (pushCleanup.endpointHash) {
          await api.logout({ pushEndpointHash: pushCleanup.endpointHash });
        } else {
          await api.logout();
        }
      }
    } catch {
      // Safe exit — always clear local state even if session already expired
    } finally {
      void purgeServiceWorkerCaches();
      if (!isMountedRef.current || logoutEpoch !== sessionEpochRef.current) {
        return;
      }
      isLoggingOutRef.current = false;
      advanceSessionEpoch();
      setIsInitializing(false);
      const cleared = resolvePostLogoutState();
      requestedTabRef.current = null;
      if (typeof window !== 'undefined' && window.location.hash) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
      setCurrentUser(cleared.currentUser);
      setCompanyProfile(cleared.companyProfile);
      setSessionExpiredMessage(cleared.sessionExpiredMessage);
      setCurrentTabState(cleared.activeTab);
    }
  };

  const handleSetupSuccess = () => {
    initializeApp();
    setCurrentTab('dashboard');
  };

  // State 0: Initial bootloader
  if (isInitializing) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center">
        <LoadingSpinner message="Resolving CoreERP security session and system state..." size="lg" />
      </div>
    );
  }

  // State 1: Database readiness & connection indicator
  const isDbOffline = dbReadiness?.status !== 'connected';
  const isPreviewMode = Boolean(currentUser?.isPreview);
  const showOfflineNotice = isDbOffline && !isPreviewMode;

  // Explicit View: Database Diagnostics & Status
  if (currentTab === 'db_status') {
    return (
      <ErrorBoundary>
        <DatabaseUnavailablePage
          readiness={dbReadiness}
          isRetrying={isRetryingConnection}
          onRetry={handleRetryConnection}
          onNavigateToLogin={() => setCurrentTab('login')}
          onNavigateToSetup={() => setCurrentTab('setup')}
        />
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Explicit View: First-time company setup wizard
  if (currentTab === 'setup') {
    return (
      <ErrorBoundary>
        <div className="min-h-screen bg-slate-950 text-slate-100 p-6 md:p-12">
          <Suspense
            fallback={
              <div className="min-h-[60vh] flex items-center justify-center">
                <LoadingSpinner message="Loading setup wizard..." size="lg" />
              </div>
            }
          >
            <SetupWizardPage
              setupStatus={setupStatus}
              readiness={dbReadiness}
              onSetupSuccess={handleSetupSuccess}
              onRecoverySuccess={() => {
                void initializeApp();
                setCurrentTab('login');
              }}
              onNavigateToLogin={() => setCurrentTab('login')}
              onNavigateToDbStatus={() => setCurrentTab('db_status')}
            />
          </Suspense>
        </div>
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Explicit View: Login Page
  if (currentTab === 'login') {
    return (
      <ErrorBoundary>
        <LoginPage
          onLoginSuccess={handleLoginSuccess}
          onNavigateToSetup={() => setCurrentTab('setup')}
          onNavigateToDbStatus={() => setCurrentTab('db_status')}
          onNavigateToDashboard={() => setCurrentTab('dashboard')}
          isSetupRequired={setupStatus?.isSetupRequired || false}
          readiness={dbReadiness}
          sessionExpiredMessage={sessionExpiredMessage}
        />
        <OfflineIndicator />
      </ErrorBoundary>
    );
  }

  // Helper check for role restrictions (safe when currentUser is null; fail-closed on loading/missing permissions)
  const isEmployee = currentUser?.role === 'EMPLOYEE';
  const isBranchAdmin = currentUser?.role === 'BRANCH_ADMIN';
  const effectiveIsPermissionsLoading = isPermissionsLoading || isAwaitingPermissionHydration;
  const paymentVoucherAccess = resolvePaymentVoucherAccessState(
    currentUser,
    effectiveIsPermissionsLoading
  );

  return (
    <ErrorBoundary>
      <AppLayout
        currentTab={currentTab}
        onTabChange={setCurrentTab}
        currentUser={currentUser}
        companyProfile={companyProfile}
        setupStatus={setupStatus}
        readiness={dbReadiness}
        isHealthLoading={isHealthLoading}
        isPermissionsLoading={effectiveIsPermissionsLoading}
        onRefreshHealth={refreshDiagnostics}
        onLogout={handleLogout}
        onNavigateToLogin={() => setCurrentTab('login')}
      >
        <Suspense
          fallback={
            <div className="min-h-[50vh] flex items-center justify-center">
              <LoadingSpinner message="Loading module..." size="md" />
            </div>
          }
        >
        {currentTab === 'dashboard' && (
          <DashboardPage
            setupStatus={setupStatus}
            readiness={dbReadiness}
            currentUser={currentUser}
            onNavigate={setCurrentTab}
          />
        )}

        {(currentTab === 'users' || currentTab === 'users-create') &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="User Administration Directory"
              phaseTag="Phase 2 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee || isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <UserAdminPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              initialOpenCreate={currentTab === 'users-create'}
              onSwitchPreviewUser={handleSwitchPreviewUser}
            />
          ))}

        {currentTab === 'company' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Company Settings & Tenant Profile"
              phaseTag="Phase 2 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee || isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <CompanyAdminPage currentUser={currentUser} onProfileUpdated={(p) => setCompanyProfile(p)} />
          ))}

        {currentTab === 'backups' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Backup & Disaster Recovery"
              phaseTag="Phase 11D Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : currentUser.role !== 'SUPER_ADMIN' || currentUser.isPreview ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="SUPER_ADMIN" />
          ) : (
            <BackupManagementPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              onRestoreSessionReset={() => void handleLogout()}
            />
          ))}

        {currentTab === 'permissions' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Permission Matrix & Access Ceilings"
              phaseTag="Phase 3 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee || isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <PermissionMatrixPage
              currentUser={currentUser}
              onPermissionsUpdated={() => {
                void refreshCurrentUserSession();
              }}
            />
          ))}

        {currentTab === 'customers' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Customer Accounts Receivable Directory"
              phaseTag="Phase 5 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <CustomersPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              onNavigateToInvoice={(_customerId) => {
                setCurrentTab('invoices');
              }}
            />
          ))}

        {currentTab === 'quotations' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Price Quotations & Billing Estimates"
              phaseTag="Phase 5 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isPermissionsLoading ? (
            <div className="min-h-[40vh] flex items-center justify-center">
              <LoadingSpinner message="Verifying Quotation permissions..." size="md" />
            </div>
          ) : isBranchAdmin ||
            (currentUser.role !== 'SUPER_ADMIN' &&
              (currentUser.effectivePermissions?.QUOTATION?.VIEW === false ||
                (currentUser.effectivePermissions?.QUOTATION?.VIEW === undefined &&
                  isEmployee))) ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <QuotationsPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              onNavigateToInvoice={(invId) => {
                setSelectedInvoiceId(invId);
                setCurrentTab('invoices');
              }}
            />
          ))}

        {currentTab === 'invoices' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Invoices & Customer Billing"
              phaseTag="Phase 5 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <InvoicesPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              initialInvoiceId={selectedInvoiceId}
              onRecordPayment={(invoice) => {
                setReceiptTargetInvoice(invoice);
                setCurrentTab('receipts');
              }}
              onViewJournal={(voucherNumber) => {
                setTargetJournalVoucherNumber(voucherNumber?.trim() || null);
                setCurrentTab('journals');
              }}
            />
          ))}

        {currentTab === 'receipts' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Receipt Vouchers"
              phaseTag="Phase 5 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <ReceiptsPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              preselectedInvoice={receiptTargetInvoice}
              onViewJournal={(voucherNumber) => {
                setTargetJournalVoucherNumber(voucherNumber?.trim() || null);
                setCurrentTab('journals');
              }}
            />
          ))}

        {currentTab === 'payments' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="General Payment Vouchers"
              phaseTag="Phase 2 Accounting Hardening"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : paymentVoucherAccess.status === 'LOADING' ? (
            <div className="min-h-[40vh] flex items-center justify-center">
              <LoadingSpinner message="Verifying Payment Voucher permissions..." size="md" />
            </div>
          ) : isBranchAdmin || !paymentVoucherAccess.canView ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <PaymentVouchersPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              onViewJournal={(voucherNumber) => {
                setTargetJournalVoucherNumber(voucherNumber?.trim() || null);
                setCurrentTab('journals');
              }}
              onNavigateToCoa={() => setCurrentTab('coa')}
              onNavigateToCompanySettings={() => setCurrentTab('company')}
            />
          ))}

        {currentTab === 'advance-allocations' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Employee Advance Allocations"
              phaseTag="Phase 5E-B2-B Advance Attribution"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : paymentVoucherAccess.status === 'LOADING' ? (
            <div className="min-h-[40vh] flex items-center justify-center">
              <LoadingSpinner message="Verifying Advance Allocation permissions..." size="md" />
            </div>
          ) : isEmployee || isBranchAdmin || !paymentVoucherAccess.canView ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <AdvanceAllocationsPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              onNavigateToPayments={() => setCurrentTab('payments')}
            />
          ))}

        {currentTab === 'employees' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Employee Management & Salary Structure"
              phaseTag="Phase 6 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <EmployeesPage currentUser={currentUser!} companyProfile={companyProfile} />
          ))}

        {currentTab === 'departments' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Departments & Designations Hierarchy"
              phaseTag="Phase 6 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <DepartmentsPage currentUser={currentUser!} />
          ))}

        {currentTab === 'my-profile' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Employee Profile & Salary Self-Service"
              phaseTag="Phase 6 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : (
            <EmployeesPage currentUser={currentUser!} companyProfile={companyProfile} isSelfServiceOnly={true} />
          ))}

        {currentTab === 'self-service' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Employee Self-Service (ESS)"
              phaseTag="Phase 7 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : (
            <EmployeeSelfServicePage currentUser={currentUser!} companyProfile={companyProfile} />
          ))}

        {currentTab === 'attendance' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Time & Attendance Tracking"
              phaseTag="Phase 7 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : (
            <AttendancePage currentUser={currentUser!} companyProfile={companyProfile} />
          ))}

        {currentTab === 'online-employees' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Online Employees · Biometric Presence"
              phaseTag="Workforce Presence"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : effectiveIsPermissionsLoading ? (
            <div className="min-h-[40vh] flex items-center justify-center">
              <LoadingSpinner message="Verifying Online Employees permissions..." size="md" />
            </div>
          ) : !canViewOnlineEmployees(currentUser, false) ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <OnlineEmployeesPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              onNavigate={setCurrentTab}
            />
          ))}

        {currentTab === 'biometric' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Biometric Terminals & LAN Hardware Bridge"
              phaseTag="Phase 8 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <BiometricDevicesPage currentUser={currentUser!} companyProfile={companyProfile} />
          ))}

        {currentTab === 'biometric-branches' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Multi-Branch Biometric Integration"
              phaseTag="Multi-Branch Operations"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : effectiveIsPermissionsLoading ? (
            <div className="min-h-[40vh] flex items-center justify-center">
              <LoadingSpinner message="Verifying Multi-Branch Biometric permissions..." size="md" />
            </div>
          ) : !canViewMultiBranchBiometric(currentUser, false) ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <MultiBranchBiometricPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              onNavigate={setCurrentTab}
            />
          ))}

        {currentTab === 'leave' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Leave Applications & Approval"
              phaseTag="Phase 7 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : (
            <LeavePage currentUser={currentUser!} companyProfile={companyProfile} />
          ))}

        {currentTab === 'payroll' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Payroll Management & Self-Service"
              phaseTag="Phase 7 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <PayrollPage
              currentUser={currentUser!}
              companyProfile={companyProfile}
              onNavigateToJournals={() => setCurrentTab('journals')}
            />
          ))}

        {currentTab === 'expenses' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Employee Expense Claims & Reimbursements"
              phaseTag="AP Reimbursements"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : (
            <div className="space-y-6">
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-lg text-emerald-400">
                    <Receipt className="w-6 h-6" />
                  </div>
                  <div>
                    <h1 className="text-xl font-bold text-white tracking-tight">
                      Employee Expense Claims & Reimbursements
                    </h1>
                    <p className="text-sm text-slate-400">
                      Submit itemized expense claims, verify original expense dates, manage two-stage approvals, and post Accounts Payable disbursements.
                    </p>
                  </div>
                </div>
              </div>
              <ExpenseModuleView currentUser={currentUser!} companyProfile={companyProfile} />
            </div>
          ))}

        {currentTab === 'coa' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Chart of Accounts (General Ledger)"
              phaseTag="Phase 4 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <ChartOfAccountsPage
              currentUser={currentUser}
              onViewStatement={(ledgerId) => {
                setStatementLedgerId(ledgerId);
                setCurrentTab('reports');
              }}
            />
          ))}

        {currentTab === 'contra' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Contra Entry Internal Transfers"
              phaseTag="Phase 4 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <ContraEntriesPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              onNavigateToLedger={(ledgerId) => {
                setStatementLedgerId(ledgerId);
                setCurrentTab('reports');
              }}
            />
          ))}

        {currentTab === 'journals' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="General Journal Double-Entry Vouchers"
              phaseTag="Phase 4 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <JournalEntriesPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              initialVoucherNumber={targetJournalVoucherNumber}
              onInitialVoucherConsumed={() => setTargetJournalVoucherNumber(null)}
            />
          ))}

        {currentTab === 'fiscal-periods' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Fiscal Periods & Accounting Controls"
              phaseTag="Batch 9 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee || isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <FiscalPeriodsPage currentUser={currentUser} companyProfile={companyProfile} />
          ))}

        {currentTab === 'reports' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Financial Statements & Running Ledgers"
              phaseTag="Phase 4 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <FinancialReportsPage
              currentUser={currentUser}
              companyProfile={companyProfile}
              initialLedgerId={statementLedgerId}
            />
          ))}

        {currentTab === 'audit' &&
          (showOfflineNotice || !currentUser ? (
            <DatabaseDisconnectedNotice
              moduleName="Security Audit Trail"
              phaseTag="Phase 3 Operational"
              readiness={dbReadiness}
              isAuthenticated={!!currentUser}
              onBackToDashboard={() => setCurrentTab('dashboard')}
              onNavigateToDiagnostics={() => setCurrentTab('health')}
              onNavigateToLogin={() => setCurrentTab('login')}
            />
          ) : isEmployee || isBranchAdmin ? (
            <AccessDenied onBackToDashboard={() => setCurrentTab('dashboard')} requiredRole="ADMIN" />
          ) : (
            <AuditLogPage companyProfile={companyProfile} />
          ))}

        {currentTab === 'health' && <SystemHealthPage />}

        {currentTab === 'modules' && <ModulesOverviewPage />}
        </Suspense>
      </AppLayout>
      <OfflineIndicator />
    </ErrorBoundary>
  );
}
