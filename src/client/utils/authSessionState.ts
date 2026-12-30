import type {
  AuthUser,
  CompanyProfile,
  DatabaseReadiness,
  LoginResponse,
  SetupStatusResponse,
} from '../../shared/types.ts';

export const OPERATIONAL_TABS = new Set<string>([
  'dashboard',
  'users',
  'users-create',
  'company',
  'backups',
  'permissions',
  'customers',
  'quotations',
  'invoices',
  'receipts',
  'payments',
  'advance-allocations',
  'employees',
  'departments',
  'my-profile',
  'self-service',
  'attendance',
  'online-employees',
  'biometric',
  'biometric-branches',
  'leave',
  'payroll',
  'expenses',
  'coa',
  'contra',
  'journals',
  'reports',
  'audit',
  'health',
  'modules',
]);

export function isOperationalTab(tab: string | null | undefined): tab is string {
  return typeof tab === 'string' && OPERATIONAL_TABS.has(tab);
}

export function parseTabFromHash(hash: string | null | undefined): string | null {
  if (!hash) return null;
  const cleaned = hash.replace(/^#\/?/, '').replace(/\/+$/, '').trim();
  return isOperationalTab(cleaned) ? cleaned : null;
}

export function formatHashForTab(tab: string): string {
  return isOperationalTab(tab) ? `#/${tab}` : '';
}

export type InitialAuthProbeResult =
  | { ok: true; user: AuthUser; company: CompanyProfile | null }
  | { ok: false; errorCode?: string; errorMessage?: string };

export interface ResolvedSessionState {
  currentUser: AuthUser | null;
  companyProfile: CompanyProfile | null;
  dbReadiness: DatabaseReadiness;
  activeTab: string;
  sessionExpiredMessage: string | null;
}

export function resolveInitialSessionState(params: {
  auth: InitialAuthProbeResult;
  readiness: DatabaseReadiness | null;
  setupStatus: SetupStatusResponse | null;
  requestedTab: string | null;
}): ResolvedSessionState {
  const { auth, readiness, setupStatus, requestedTab } = params;

  const fallbackDisconnected: DatabaseReadiness = {
    status: 'disconnected',
    database: 'PostgreSQL',
    error: 'Backend API or database probe did not return a valid response.',
  };

  if (auth.ok) {
    const resolvedReadiness: DatabaseReadiness =
      readiness?.status === 'connected'
        ? readiness
        : !auth.user.isPreview
        ? { status: 'connected', database: 'PostgreSQL' }
        : readiness || fallbackDisconnected;

    const activeTab = isOperationalTab(requestedTab) ? requestedTab : 'dashboard';

    return {
      currentUser: auth.user,
      companyProfile: auth.company,
      dbReadiness: resolvedReadiness,
      activeTab,
      sessionExpiredMessage: null,
    };
  }

  const resolvedReadiness = readiness || fallbackDisconnected;
  const errorCode = !auth.ok && 'errorCode' in auth ? auth.errorCode : undefined;
  const errorMessage = !auth.ok && 'errorMessage' in auth ? auth.errorMessage : undefined;
  const isExpiredOrRevoked =
    errorCode === 'SESSION_EXPIRED' || errorCode === 'ACCOUNT_INACTIVE_OR_REVOKED';
  const sessionExpiredMessage = isExpiredOrRevoked
    ? errorMessage || 'Your session has expired. Please sign in again.'
    : null;

  let activeTab = 'dashboard';
  if (setupStatus?.databaseConnected && setupStatus.isSetupRequired) {
    activeTab = requestedTab === 'login' ? 'login' : 'setup';
  } else if (setupStatus?.databaseConnected && !setupStatus.isSetupRequired) {
    activeTab = 'login';
  } else if (
    requestedTab === 'login' ||
    requestedTab === 'setup' ||
    requestedTab === 'db_status'
  ) {
    activeTab = requestedTab;
  }

  return {
    currentUser: null,
    companyProfile: null,
    dbReadiness: resolvedReadiness,
    activeTab,
    sessionExpiredMessage,
  };
}

export function resolvePostLoginState(params: {
  data: LoginResponse;
  currentReadiness: DatabaseReadiness | null;
  requestedTab: string | null;
}): {
  currentUser: AuthUser;
  companyProfile: CompanyProfile | null;
  dbReadiness: DatabaseReadiness | null;
  activeTab: string;
  sessionExpiredMessage: null;
} {
  const { data, currentReadiness, requestedTab } = params;
  const dbReadiness =
    !data.user.isPreview && currentReadiness?.status !== 'connected'
      ? { status: 'connected' as const, database: 'PostgreSQL' as const }
      : currentReadiness;

  return {
    currentUser: data.user,
    companyProfile: data.company,
    dbReadiness,
    activeTab: isOperationalTab(requestedTab) ? requestedTab : 'dashboard',
    sessionExpiredMessage: null,
  };
}

export function resolvePostLogoutState(): {
  currentUser: null;
  companyProfile: null;
  activeTab: 'login';
  sessionExpiredMessage: null;
} {
  return {
    currentUser: null,
    companyProfile: null,
    activeTab: 'login',
    sessionExpiredMessage: null,
  };
}

export type PaymentVoucherAccessStatus =
  | 'LOADING'
  | 'UNAUTHENTICATED'
  | 'ALLOWED'
  | 'DENIED'
  | 'MISSING_PERMISSIONS';

export interface PaymentVoucherAccessState {
  status: PaymentVoucherAccessStatus;
  canView: boolean;
}

/**
 * Resolves Payment Voucher visibility/access fail-closed:
 * - While auth/permissions are loading/hydrating -> LOADING (never grants access).
 * - Unauthenticated -> UNAUTHENTICATED (no access).
 * - SUPER_ADMIN -> ALLOWED (matches backend PermissionService.hasPermission).
 * - Non-SUPER_ADMIN requires explicit effectivePermissions.PAYMENT_VOUCHER.VIEW === true.
 * - Explicit VIEW === false -> DENIED.
 * - Missing/incomplete/failed effectivePermissions -> MISSING_PERMISSIONS (fail closed, never grants access).
 */
export function resolvePaymentVoucherAccessState(
  currentUser: AuthUser | null,
  isPermissionsLoading = false
): PaymentVoucherAccessState {
  if (isPermissionsLoading) {
    return { status: 'LOADING', canView: false };
  }

  if (!currentUser) {
    return { status: 'UNAUTHENTICATED', canView: false };
  }

  if (currentUser.role === 'SUPER_ADMIN') {
    return { status: 'ALLOWED', canView: true };
  }

  const viewPermission = currentUser.effectivePermissions?.PAYMENT_VOUCHER?.VIEW;
  if (viewPermission === true) {
    return { status: 'ALLOWED', canView: true };
  }

  if (viewPermission === false) {
    return { status: 'DENIED', canView: false };
  }

  return { status: 'MISSING_PERMISSIONS', canView: false };
}

/**
 * Resolves access to the Online Employees biometric presence directory.
 * Strictly restricted to non-EMPLOYEE operational/admin roles unless explicitly denied
 * via effectivePermissions.ATTENDANCE.VIEW === false (matches GET /api/attendance/online).
 */
export function canViewOnlineEmployees(
  currentUser: AuthUser | null,
  isPermissionsLoading = false
): boolean {
  if (isPermissionsLoading || !currentUser) return false;
  if (currentUser.role === 'SUPER_ADMIN') return true;
  if (currentUser.role === 'EMPLOYEE') return false;
  if (currentUser.effectivePermissions?.ATTENDANCE?.VIEW === false) return false;
  return (
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'VICE_ADMIN' ||
    currentUser.role === 'BRANCH_ADMIN'
  );
}

/**
 * Resolves access to the Multi-Branch Biometric Integration console.
 * Strictly restricted to non-EMPLOYEE roles unless BIOMETRIC.VIEW is explicitly denied.
 */
export function canViewMultiBranchBiometric(
  currentUser: AuthUser | null,
  isPermissionsLoading = false
): boolean {
  if (isPermissionsLoading || !currentUser) return false;
  if (currentUser.role === 'SUPER_ADMIN') return true;
  if (currentUser.role === 'EMPLOYEE') return false;
  if (currentUser.effectivePermissions?.BIOMETRIC?.VIEW === false) return false;
  return (
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'VICE_ADMIN' ||
    currentUser.role === 'BRANCH_ADMIN'
  );
}

/**
 * Only SUPER_ADMIN can deactivate biometric devices.
 */
export function canDeactivateBiometricDevices(currentUser: AuthUser | null): boolean {
  return currentUser?.role === 'SUPER_ADMIN';
}

/**
 * Branch creation/administration is restricted to company-wide admin roles.
 */
export function canManageBranches(currentUser: AuthUser | null): boolean {
  return (
    currentUser?.role === 'SUPER_ADMIN' ||
    currentUser?.role === 'ADMIN' ||
    currentUser?.role === 'VICE_ADMIN'
  );
}

/**
 * Sanitizes a registered employee mobile number for safe mobile-only `tel:` links.
 * Returns normalized dial string (optional leading `+` plus 7..15 digits) or `null` if invalid.
 */
export function sanitizeTelHref(phone: string | null | undefined): string | null {
  if (!phone || typeof phone !== 'string') return null;
  const trimmed = phone.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  // Reject non-phone schemes or alphabetic injection attempts
  if (/[a-zA-Z]/.test(trimmed)) return null;

  const hasLeadingPlus = trimmed.startsWith('+');
  const digitsOnly = trimmed.replace(/\D/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return null;
  }
  return hasLeadingPlus ? `+${digitsOnly}` : digitsOnly;
}

/**
 * Validates employee photo URLs so only safe HTTP(S), root-relative `/`, or `data:image/*`
 * (non-SVG) URLs render in `<img>`.
 */
export function isSafeImageSrc(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return !trimmed.startsWith('//');
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}


