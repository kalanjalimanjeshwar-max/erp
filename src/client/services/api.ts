import {
  HealthResponse,
  ReadinessResponse,
  SetupStatusResponse,
  InitialSetupRequest,
  InitialSetupResult,
  ApiErrorResponse,
  LoginRequest,
  LoginResponse,
  UserListItem,
  CreateUserRequest,
  UpdateCompanyProfileRequest,
  CompanyProfile,
  CompanyBankDetailsResponse,
  CompanyBankDetailsMutationResponse,
  UpsertCompanyBankDetailsRequest,
  DocumentPrintSettings,
  DocumentPrintSettingsUpdateResponse,
  DocumentPrintType,
  CompanySettingsChangeRequestItem,
  SettingsChangeRequestStatus,
  Role,
  AppModule,
  AppAction,
  AuditLogData,
  AccountRootType,
  JournalSourceModule,
  JournalStatus,
  AccountGroupItem,
  CreateAccountGroupRequest,
  AccountLedgerItem,
  CreateAccountLedgerRequest,
  UpdateAccountLedgerRequest,
  SuggestedLedgerCodeResponse,
  JournalEntryItem,
  CreateJournalEntryRequest,
  UpdateJournalEntryRequest,
  DeleteVoucherDraftResult,
  ContraEntryItem,
  ContraEligibleLedgersResponse,
  CreateContraEntryRequest,
  UpdateContraEntryRequest,
  TrialBalanceReport,
  LedgerStatementReport,
  ProfitAndLossReport,
  BalanceSheetReport,
  OpeningBalanceValidationResult,
  CashBankBookReport,
  CustomerItem,
  CreateCustomerRequest,
  DeleteCustomerResponse,
  UpdateCustomerRequest,
  QuotationItem,
  QuotationStatus,
  CreateQuotationRequest,
  UpdateQuotationRequest,
  SoftDeleteQuotationResponse,
  InvoiceItem,
  InvoiceStatus,
  CreateInvoiceRequest,
  UpdateInvoiceRequest,
  IssueInvoiceRequest,
  CustomerReceiptItem,
  ReceiptEligibleLedgersResponse,
  ReceiptStatus,
  CreateCustomerReceiptRequest,
  PaymentVoucherCategory,
  PaymentVoucherStatus,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
  CreatePaymentVoucherRequest,
  UpdatePaymentVoucherRequest,
  EmployeeAdvanceAllocationStatus,
  EmployeeAdvanceAllocationItem,
  EmployeeAdvanceAllocationDetail,
  AdvanceAllocationEmployeeLookupResponse,
  EligibleAdvanceVoucherOption,
  CreateEmployeeAdvanceAllocationRequest,
  DepartmentItem,
  CreateDepartmentRequest,
  UpdateDepartmentRequest,
  DesignationItem,
  CreateDesignationRequest,
  UpdateDesignationRequest,
  EmployeeItem,
  EmployeeAccountStatementReport,
  CreateEmployeeRequest,
  UpdateEmployeeRequest,
  ResignEmployeeRequest,
  RehireEmployeeRequest,
  RehireEmployeeResponse,
  EmploymentHistoryPeriodItem,
  CreateEmployeeLoginRequest,
  LinkEmployeeLedgerRequest,
  SalaryRevisionItem,
  CreateSalaryRevisionRequest,
  EmployeeWorkPolicyRevisionItem,
  CreateEmployeeWorkPolicyRevisionRequest,
  EmployeeStatus,
  PreviewLoginResponse,
  ShiftItem,
  CreateShiftRequest,
  UpdateShiftRequest,
  AttendanceItem,
  AttendanceStatus,
  CreateAttendanceRequest,
  UpdateAttendanceRequest,
  WorkingHoursSummary,
  AdminNotificationItem,
  NotificationListResponse,
  NotificationMutationResponse,
  NotificationReadAllResponse,
  NotificationUnreadCountResponse,
  LeaveTypeItem,
  CreateLeaveTypeRequest,
  UpdateLeaveTypeRequest,
  LeaveRequestItem,
  LeaveStatus,
  MonthlyLeaveSummary,
  CreateLeaveRequestInput,
  ReviewLeaveRequestInput,
  PayrollPeriodItem,
  PayrollStatus,
  CreatePayrollPeriodRequest,
  PayslipItem,
  PayslipStatus,
  PostPayrollRequest,
  ApprovePayrollAccountsRequest,
  BiometricTerminalItem,
  BiometricTerminalStatus,
  CreateBiometricTerminalRequest,
  CreateBiometricTerminalResponse,
  UpdateBiometricTerminalRequest,
  CompanyBranchItem,
  CreateBranchRequest,
  UpdateBranchRequest,
  OnlineEmployeesResponse,
  MultiBranchSummaryResponse,
  TestBiometricConnectionResponse,
  TriggerTerminalSyncResponse,
  TriggerTerminalUserSyncResponse,
  TerminalUserSyncStatusResponse,
  DeviceEnrolledUserItem,
  BatchPunchSubmissionRequest,
  BatchPunchSubmissionResponse,
  TerminalHeartbeatRequest,
  TerminalHeartbeatResponse,
  PunchSyncStatus,
  RawPunchLogItem,
  PunchReconciliationOptions,
  PunchReconciliationResponse,
  PunchSyncSummaryResponse,
  EmployeeBiometricMappingInput,
  EmployeeBiometricMappingItem,
  BiometricTerminalEnrollmentOptionsResponse,
  ExpenseClaimItem,
  ExpenseClaimStatus,
  ExpenseClaimAttachmentItem,
  CreateExpenseClaimRequest,
  UpdateExpenseClaimRequest,
  ReviewExpenseClaimRequest,
  PayExpenseClaimRequest,
  ExpenseSummaryReport,
  CompanyBankAccountItem,
  CreateCompanyBankAccountRequest,
  UpdateCompanyBankAccountRequest,
  ExpenseCapabilitiesResponse,
  CustomerDuplicateMatch,
  DocumentPrintLayoutConfig,
  BrandingAssetType,
  CompanyBrandingAssetItem,
  CompanyBrandingAssetsState,
  BrandingAssetMutationResponse,
  DefaultEmployeeLedgerGroupConfigResponse,
  DefaultEmployeeLedgerGroupMutationResponse,
  UpdateDefaultEmployeeLedgerGroupRequest,
  FiscalPeriodItem,
  FiscalPeriodBlockerSummary,
  CreateFiscalPeriodRequest,
  GenerateFiscalYearPeriodsRequest,
  FinancialControlsResponse,
  UpdateFinancialControlsRequest,
  FinancialControlsMutationResponse,
  DayBookReport,
  CustomerReceivablesAgingReport,
  SupplierPayablesReport,
  SalesTaxSummaryReport,
  FinancialIntegrityDiagnosticsReport,
  EnhancedAuditLogFilter,
  EnhancedAuditLogResponse,
  ReportExportType,
  ReportExportQueryParams,
  BackupListResponseDto,
  CreateBackupApiResponseDto,
  VerifyServerBackupResponseDto,
  BackupUploadVerificationResponseDto,
  RestorePreviewSummaryDto,
  RestoreExecutionResponseDto,
  PruneBackupsResponseDto,
  PushClientConfigResponse,
  RegisterPushSubscriptionRequest,
  PushSubscriptionSummaryResponse,
  DeletePushSubscriptionResponse,
  DeleteAllPushSubscriptionsResponse,
  SendTestPushResponse,
} from '../../shared/types.ts';
import {
  MAX_BRANDING_FILE_SIZE_BYTES,
  MIN_BRANDING_IMAGE_DIM_PX,
  MAX_BRANDING_IMAGE_DIM_PX,
  formatFileSizeLabel,
} from '../../shared/branding.ts';
import type { UnifiedExportableDocumentPayload } from '../../shared/export/document-branding.ts';

export interface BrandingUploadPayload {
  fileName: string;
  mimeType: string;
  dataBase64: string;
  fallbackPngBase64?: string | null;
  widthPx: number;
  heightPx: number;
}

export async function fileToBrandingUploadPayload(
  file: File,
  assetType?: BrandingAssetType
): Promise<BrandingUploadPayload> {
  const isPaymentQr = assetType === 'PAYMENT_QR';
  const lowerName = (file.name || '').toLowerCase();
  const validExt = isPaymentQr
    ? lowerName.endsWith('.png') || lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')
    : lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg') ||
      lowerName.endsWith('.webp');
  if (!validExt) {
    throw new Error(
      isPaymentQr
        ? 'Unsupported file format for Payment QR. Please choose a PNG, JPG, or JPEG image.'
        : 'Unsupported file format. Please choose a PNG, JPG, JPEG, or WebP image.'
    );
  }
  if (file.size <= 0) {
    throw new Error('Selected file is empty.');
  }
  if (file.size > MAX_BRANDING_FILE_SIZE_BYTES) {
    throw new Error(
      `File size (${formatFileSizeLabel(file.size)}) exceeds the maximum limit of 2 MB.`
    );
  }

  const dataUri = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Failed to read image file from disk.'));
    reader.readAsDataURL(file);
  });

  const dimsAndFallback = await new Promise<{
    widthPx: number;
    heightPx: number;
    fallbackPngBase64: string | null;
  }>((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const widthPx = img.naturalWidth;
      const heightPx = img.naturalHeight;
      if (
        widthPx < MIN_BRANDING_IMAGE_DIM_PX ||
        heightPx < MIN_BRANDING_IMAGE_DIM_PX ||
        widthPx > MAX_BRANDING_IMAGE_DIM_PX ||
        heightPx > MAX_BRANDING_IMAGE_DIM_PX
      ) {
        reject(
          new Error(
            `Image dimensions (${widthPx}x${heightPx}px) must be between ${MIN_BRANDING_IMAGE_DIM_PX}px and ${MAX_BRANDING_IMAGE_DIM_PX}px.`
          )
        );
        return;
      }

      let fallbackPngBase64: string | null = null;
      const isWebp =
        !isPaymentQr && (file.type === 'image/webp' || lowerName.endsWith('.webp'));
      if (isWebp && typeof document !== 'undefined') {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = widthPx;
          canvas.height = heightPx;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0);
            fallbackPngBase64 = canvas.toDataURL('image/png');
          }
        } catch {
          fallbackPngBase64 = null;
        }
      }

      resolve({ widthPx, heightPx, fallbackPngBase64 });
    };
    img.onerror = () => reject(new Error('Selected file could not be decoded as a valid image.'));
    img.src = dataUri;
  });

  const normalizedMime =
    file.type === 'image/jpg'
      ? 'image/jpeg'
      : file.type ||
        (lowerName.endsWith('.png')
          ? 'image/png'
          : lowerName.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg');

  return {
    fileName: file.name,
    mimeType: normalizedMime,
    dataBase64: dataUri,
    fallbackPngBase64: dimsAndFallback.fallbackPngBase64,
    widthPx: dimsAndFallback.widthPx,
    heightPx: dimsAndFallback.heightPx,
  };
}

export class ApiError extends Error {
  code: string;
  statusCode: number;
  details?: unknown;

  constructor(message: string, statusCode: number, code: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...options,
      credentials: 'include', // Include HttpOnly session cookie
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'CoreERP',
        ...options?.headers,
      },
    });
  } catch (err: unknown) {
    throw new ApiError(
      'Unable to connect to CoreERP backend server. Please check if the service is running.',
      0,
      'NETWORK_FAILURE',
      err
    );
  }

  if (!response.ok) {
    let errorData: ApiErrorResponse | null = null;
    try {
      errorData = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON response
    }

    const code = errorData?.error?.code || `HTTP_${response.status}`;
    const message = errorData?.error?.message || response.statusText || 'An API error occurred';
    throw new ApiError(message, response.status, code, errorData?.error?.details);
  }

  return response.json() as Promise<T>;
}

async function requestBlob(
  path: string,
  options?: RequestInit
): Promise<{ blob: Blob; fileName: string | null }> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...options,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'CoreERP',
        ...options?.headers,
      },
    });
  } catch (err: unknown) {
    throw new ApiError(
      'Unable to connect to CoreERP backend server. Please check if the service is running.',
      0,
      'NETWORK_FAILURE',
      err
    );
  }

  if (!response.ok) {
    let errorData: ApiErrorResponse | null = null;
    try {
      errorData = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON response
    }

    const code = errorData?.error?.code || `HTTP_${response.status}`;
    const message = errorData?.error?.message || response.statusText || 'An API error occurred';
    throw new ApiError(message, response.status, code, errorData?.error?.details);
  }

  const disposition = response.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";\n]+)"?/i);
  const fileName = match && match[1] ? decodeURIComponent(match[1].trim()) : null;
  const blob = await response.blob();
  return { blob, fileName };
}

async function requestMultipart<T>(path: string, formData: FormData): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      // Do NOT set Content-Type manually so desktop & mobile browsers generate the exact boundary.
      headers: {
        'X-Requested-With': 'CoreERP',
      },
      body: formData,
    });
  } catch (err: unknown) {
    throw new ApiError(
      'Unable to connect to CoreERP backend server. Please check if the service is running.',
      0,
      'NETWORK_FAILURE',
      err
    );
  }

  if (!response.ok) {
    let errorData: ApiErrorResponse | null = null;
    try {
      errorData = (await response.json()) as ApiErrorResponse;
    } catch {
      // Non-JSON response
    }
    const code = errorData?.error?.code || `HTTP_${response.status}`;
    const message = errorData?.error?.message || response.statusText || 'An API error occurred';
    throw new ApiError(message, response.status, code, errorData?.error?.details);
  }

  return response.json() as Promise<T>;
}

/**
 * Maximum archive size allowed when falling back to in-memory `response.blob()`.
 * Primary downloads use browser-native streaming navigation (`triggerNativeBrowserDownload`)
 * so large archives never allocate browser JavaScript heap memory.
 */
export const MAX_BACKUP_BLOB_FALLBACK_BYTES = 64 * 1024 * 1024;

export interface BackupDownloadInitiationResult {
  dispatched: boolean;
  strategy: 'native-stream' | 'blob-fallback';
  fileName: string;
  sha256: string | null;
  sizeBytes: number | null;
  fallbackUrl: string;
}

function parseDownloadDispositionFileName(disposition: string, backupId: string): string {
  const utf8Match = disposition.match(/filename\*=UTF-8''([^;\n]+)/i);
  const basicMatch = disposition.match(/filename="([^";\n]+)"/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // Fall through to safe fallback
    }
  }
  return basicMatch?.[1]?.trim() || `backup-${backupId.slice(0, 8)}.coreerp-backup`;
}

function isDownloadAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function mapBackupDownloadPreflightError(response: Response): ApiError {
  const serverCode = response.headers.get('X-Error-Code') || '';
  if (response.status === 401) {
    return new ApiError(
      'Your session has expired. Please sign in again to download backups.',
      401,
      serverCode || 'SESSION_EXPIRED'
    );
  }
  if (response.status === 403) {
    return new ApiError(
      'Access denied. Live Super Admin authorization in this company is required.',
      403,
      serverCode || 'SUPER_ADMIN_REQUIRED'
    );
  }
  if (response.status === 404) {
    return new ApiError(
      'Backup archive was not found for this company.',
      404,
      serverCode || 'BACKUP_NOT_FOUND'
    );
  }
  if (response.status === 429) {
    return new ApiError(
      'Too many backup download attempts. Please wait a moment and try again.',
      429,
      serverCode || 'RATE_LIMIT_EXCEEDED'
    );
  }
  if (response.status === 503) {
    return new ApiError(
      'Backup storage is temporarily unavailable. Please try again shortly.',
      503,
      serverCode || 'BACKUP_STORAGE_UNAVAILABLE'
    );
  }
  return new ApiError(
    response.statusText || 'Unable to initiate backup download.',
    response.status,
    serverCode || `HTTP_${response.status}`
  );
}

/**
 * Triggers a browser-native streaming download via a same-origin anchor click.
 * Relies on the `HttpOnly` session cookie (never places credentials or passphrases in URLs)
 * and avoids loading the archive into JavaScript memory on desktop and mobile browsers.
 * Never calls `window.open()` so the user stays on the current page.
 */
export function triggerNativeBrowserDownload(downloadUrl: string, fileName: string): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  // Strict same-origin relative path guard
  if (!downloadUrl.startsWith('/api/backups/') || downloadUrl.includes('..') || downloadUrl.includes('\\')) {
    return false;
  }
  try {
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = fileName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return true;
  } catch {
    return false;
  }
}

/**
 * Triggers a standard browser file download suitable for desktop and mobile browsers.
 * Returns `true` once the download action has been dispatched to the browser.
 * Note: browsers do not report final local filesystem save completion to web apps.
 */
export function triggerBrowserFileDownload(blob: Blob, fileName: string): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false;
  }
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return true;
  } finally {
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }
}

export const api = {
  // Diagnostics & Initial Bootstrap
  getHealth: () => request<HealthResponse>('/api/health'),
  getReadiness: () => request<ReadinessResponse>('/api/ready'),
  getSetupStatus: () => request<SetupStatusResponse>('/api/setup/status'),
  bootstrapSetup: (data: InitialSetupRequest) =>
    request<InitialSetupResult>('/api/setup/bootstrap', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  stageSetupBrandingAsset: (data: {
    assetType: BrandingAssetType;
    fileName: string;
    mimeType: string;
    dataBase64: string;
    fallbackPngBase64?: string | null;
  }) =>
    request<CompanyBrandingAssetItem>('/api/setup/branding/upload', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deleteStagedSetupBrandingAsset: (id: string) =>
    request<{ success: boolean }>(`/api/setup/branding/assets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Authentication
  login: (data: LoginRequest) =>
    request<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  previewLogin: (data: { id: string; password: string }) =>
    request<PreviewLoginResponse>('/api/auth/preview-login', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  logout: (options?: { pushEndpointHash?: string }) =>
    request<{ success: boolean; message: string }>('/api/auth/logout', {
      method: 'POST',
      ...(options?.pushEndpointHash
        ? { body: JSON.stringify({ pushEndpointHash: options.pushEndpointHash }) }
        : {}),
    }),
  getMe: () => request<LoginResponse>('/api/auth/me'),

  // Phase 2B: Web Push Subscription APIs
  getPushConfig: () => request<PushClientConfigResponse>('/api/notifications/push/config'),
  registerPushSubscription: (data: RegisterPushSubscriptionRequest) =>
    request<PushSubscriptionSummaryResponse>('/api/notifications/push/subscriptions', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  deletePushSubscription: (identifier: { endpointHash?: string; endpoint?: string }) =>
    request<DeletePushSubscriptionResponse>('/api/notifications/push/subscriptions', {
      method: 'DELETE',
      body: JSON.stringify(identifier),
    }),
  deleteAllPushSubscriptions: () =>
    request<DeleteAllPushSubscriptionsResponse>('/api/notifications/push/subscriptions/all', {
      method: 'DELETE',
    }),
  sendTestPush: () =>
    request<SendTestPushResponse>('/api/notifications/push/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  // User Administration
  listUsers: (params?: { search?: string; role?: Role; isActive?: boolean }) => {
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.append('search', params.search);
    if (params?.role) searchParams.append('role', params.role);
    if (params?.isActive !== undefined) searchParams.append('isActive', String(params.isActive));
    const qs = searchParams.toString();
    return request<UserListItem[]>(`/api/users${qs ? `?${qs}` : ''}`);
  },
  createUser: (data: CreateUserRequest) =>
    request<UserListItem>('/api/users', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateUserRole: (userId: string, role: Role) =>
    request<{ success: boolean }>(`/api/users/${userId}/role`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),
  updateUserStatus: (userId: string, isActive: boolean) =>
    request<{ success: boolean }>(`/api/users/${userId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive }),
    }),
  resetUserPassword: (userId: string, newPassword: string) =>
    request<{ success: boolean }>(`/api/users/${userId}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword }),
    }),

  // Company Administration
  getCompanyProfile: () => request<CompanyProfile>('/api/company/profile'),
  updateCompanyProfile: (data: UpdateCompanyProfileRequest) =>
    request<CompanyProfile>('/api/company/profile', {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getDocumentPrintSettings: () => request<DocumentPrintSettings>('/api/company/print-settings'),
  updateDocumentPrintSettings: (data: DocumentPrintSettings) =>
    request<DocumentPrintSettingsUpdateResponse>('/api/company/print-settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getDefaultEmployeeLedgerGroup: () =>
    request<DefaultEmployeeLedgerGroupConfigResponse>('/api/company/employee-ledger-group'),
  updateDefaultEmployeeLedgerGroup: (data: UpdateDefaultEmployeeLedgerGroupRequest) =>
    request<DefaultEmployeeLedgerGroupMutationResponse>('/api/company/employee-ledger-group', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getFinancialControls: () =>
    request<FinancialControlsResponse>('/api/company/financial-controls'),
  updateFinancialControls: (data: UpdateFinancialControlsRequest) =>
    request<FinancialControlsMutationResponse>('/api/company/financial-controls', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getCompanySettingsChangeRequests: (status?: SettingsChangeRequestStatus) =>
    request<CompanySettingsChangeRequestItem[]>(
      `/api/company/change-requests${status ? `?status=${encodeURIComponent(status)}` : ''}`
    ),
  approveCompanySettingsChangeRequest: (id: string) =>
    request<{ request: CompanySettingsChangeRequestItem; profile: CompanyProfile }>(
      `/api/company/change-requests/${id}/approve`,
      { method: 'POST' }
    ),
  rejectCompanySettingsChangeRequest: (id: string, reason?: string) =>
    request<CompanySettingsChangeRequestItem>(`/api/company/change-requests/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  getCompanyBankDetails: (
    mode: 'admin' | 'print' = 'admin',
    params?: {
      docType?: DocumentPrintType;
      docId?: string;
      isDraftPreview?: boolean;
      previewEnabled?: boolean;
    }
  ) => {
    const query = new URLSearchParams();
    if (mode === 'print') query.set('mode', 'print');
    if (params?.docType) query.set('docType', params.docType);
    if (params?.docId) query.set('docId', params.docId);
    if (params?.isDraftPreview) query.set('isDraftPreview', 'true');
    if (params?.previewEnabled) query.set('previewEnabled', 'true');
    const qs = query.toString();
    return request<CompanyBankDetailsResponse>(`/api/company/bank-details${qs ? `?${qs}` : ''}`);
  },
  upsertCompanyBankDetails: (data: UpsertCompanyBankDetailsRequest) =>
    request<CompanyBankDetailsMutationResponse>('/api/company/bank-details', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteCompanyBankDetails: () =>
    request<CompanyBankDetailsMutationResponse>('/api/company/bank-details', {
      method: 'DELETE',
    }),
  getCompanyBankAccounts: (isActive?: boolean) =>
    request<CompanyBankAccountItem[]>(
      `/api/company/bank-accounts${isActive !== undefined ? `?isActive=${isActive}` : ''}`
    ),
  createCompanyBankAccount: (data: CreateCompanyBankAccountRequest) =>
    request<CompanyBankAccountItem>('/api/company/bank-accounts', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateCompanyBankAccount: (id: string, data: UpdateCompanyBankAccountRequest) =>
    request<CompanyBankAccountItem>(`/api/company/bank-accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  setDefaultCompanyBankAccount: (id: string) =>
    request<CompanyBankAccountItem>(`/api/company/bank-accounts/${encodeURIComponent(id)}/default`, {
      method: 'POST',
    }),
  updateCompanyBankAccountStatus: (id: string, isActive: boolean) =>
    request<CompanyBankAccountItem>(`/api/company/bank-accounts/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive }),
    }),
  deleteCompanyBankAccount: (id: string) =>
    request<{ success: boolean; id: string }>(`/api/company/bank-accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Permission Matrix
  getPermissionMatrix: () =>
    request<Record<Role, Record<AppModule, Record<AppAction, boolean>>>>('/api/permissions/matrix'),
  setPermissionOverride: (data: {
    role: Role;
    module: AppModule;
    action: AppAction;
    isGranted: boolean;
  }) =>
    request<{ success: boolean }>('/api/permissions/override', {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  // Audit Logs
  getAuditLogs: (params?: { limit?: number; offset?: number; entity?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.limit) searchParams.append('limit', String(params.limit));
    if (params?.offset) searchParams.append('offset', String(params.offset));
    if (params?.entity) searchParams.append('entity', params.entity);
    const qs = searchParams.toString();
    return request<AuditLogData[]>(`/api/audit-logs${qs ? `?${qs}` : ''}`);
  },
  queryAuditLogs: (params?: EnhancedAuditLogFilter) => {
    const searchParams = new URLSearchParams();
    searchParams.append('paginated', 'true');
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.action) searchParams.append('action', params.action);
    if (params?.entity) searchParams.append('entity', params.entity);
    if (params?.severity) searchParams.append('severity', params.severity);
    if (params?.userId) searchParams.append('userId', params.userId);
    if (params?.correlationId) searchParams.append('correlationId', params.correlationId);
    if (params?.limit !== undefined) searchParams.append('limit', String(params.limit));
    if (params?.offset !== undefined) searchParams.append('offset', String(params.offset));
    const qs = searchParams.toString();
    return request<EnhancedAuditLogResponse>(`/api/audit-logs${qs ? `?${qs}` : ''}`);
  },

  // ==========================================
  // Phase 4 Accounting APIs
  // ==========================================

  // Chart of Accounts: Groups
  getAccountGroups: () => request<AccountGroupItem[]>('/api/accounting/groups'),
  createAccountGroup: (data: CreateAccountGroupRequest) =>
    request<AccountGroupItem>('/api/accounting/groups', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Chart of Accounts: Ledgers
  getAccountLedgers: (params?: {
    groupId?: string;
    rootType?: AccountRootType;
    isActive?: boolean;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.groupId) searchParams.append('groupId', params.groupId);
    if (params?.rootType) searchParams.append('rootType', params.rootType);
    if (params?.isActive !== undefined) searchParams.append('isActive', String(params.isActive));
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<AccountLedgerItem[]>(`/api/accounting/ledgers${qs ? `?${qs}` : ''}`);
  },
  getLedgers: (params?: {
    groupId?: string;
    rootType?: AccountRootType;
    isActive?: boolean;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.groupId) searchParams.append('groupId', params.groupId);
    if (params?.rootType) searchParams.append('rootType', params.rootType);
    if (params?.isActive !== undefined) searchParams.append('isActive', String(params.isActive));
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<AccountLedgerItem[]>(`/api/accounting/ledgers${qs ? `?${qs}` : ''}`);
  },
  suggestAccountLedgerCode: (groupId: string) =>
    request<SuggestedLedgerCodeResponse>(
      `/api/accounting/ledgers/suggest-code?groupId=${encodeURIComponent(groupId)}`
    ),
  createAccountLedger: (data: CreateAccountLedgerRequest) =>
    request<AccountLedgerItem>('/api/accounting/ledgers', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateAccountLedger: (id: string, data: UpdateAccountLedgerRequest) =>
    request<AccountLedgerItem>(`/api/accounting/ledgers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  toggleAccountLedgerStatus: (id: string, isActive: boolean) =>
    request<{ success: boolean }>(`/api/accounting/ledgers/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive }),
    }),

  // Double-Entry Journals
  getJournals: (params?: {
    status?: JournalStatus;
    fromDate?: string;
    toDate?: string;
    ledgerId?: string;
    sourceModule?: JournalSourceModule;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.ledgerId) searchParams.append('ledgerId', params.ledgerId);
    if (params?.sourceModule) searchParams.append('sourceModule', params.sourceModule);
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<JournalEntryItem[]>(`/api/accounting/journals${qs ? `?${qs}` : ''}`);
  },
  getJournal: (id: string) => request<JournalEntryItem>(`/api/accounting/journals/${id}`),
  createJournal: (data: CreateJournalEntryRequest) =>
    request<JournalEntryItem>('/api/accounting/journals', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateJournal: (id: string, data: UpdateJournalEntryRequest) =>
    request<JournalEntryItem>(`/api/accounting/journals/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteJournal: (id: string) =>
    request<DeleteVoucherDraftResult>(`/api/accounting/journals/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  postJournal: (id: string, dateOverrideReason?: string) =>
    request<JournalEntryItem>(`/api/accounting/journals/${id}/post`, {
      method: 'POST',
      ...(dateOverrideReason ? { body: JSON.stringify({ dateOverrideReason }) } : {}),
    }),
  reverseJournal: (id: string, reason: string) =>
    request<{ original: JournalEntryItem; reversal: JournalEntryItem }>(
      `/api/accounting/journals/${id}/reverse`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  // Contra Entries (Cash & Bank Internal Transfers)
  getContraEligibleLedgers: () =>
    request<ContraEligibleLedgersResponse>('/api/accounting/contra/eligible-ledgers'),
  getContraEntries: (params?: {
    status?: JournalStatus;
    fromDate?: string;
    toDate?: string;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<ContraEntryItem[]>(`/api/accounting/contra${qs ? `?${qs}` : ''}`);
  },
  getContraEntry: (id: string) => request<ContraEntryItem>(`/api/accounting/contra/${id}`),
  createContraEntry: (data: CreateContraEntryRequest) =>
    request<ContraEntryItem>('/api/accounting/contra', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateContraEntry: (id: string, data: UpdateContraEntryRequest) =>
    request<ContraEntryItem>(`/api/accounting/contra/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteContraEntry: (id: string) =>
    request<DeleteVoucherDraftResult>(`/api/accounting/contra/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  postContraEntry: (id: string, dateOverrideReason?: string) =>
    request<ContraEntryItem>(`/api/accounting/contra/${id}/post`, {
      method: 'POST',
      ...(dateOverrideReason ? { body: JSON.stringify({ dateOverrideReason }) } : {}),
    }),
  reverseContraEntry: (id: string, reason: string) =>
    request<{ original: ContraEntryItem; reversal: ContraEntryItem }>(
      `/api/accounting/contra/${id}/reverse`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  // Opening Balance Validation & Reports
  validateOpeningBalances: () =>
    request<OpeningBalanceValidationResult>('/api/accounting/opening-balances/validate'),
  getLedgerStatement: (ledgerId: string, params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<LedgerStatementReport>(
      `/api/accounting/reports/ledger-statement/${ledgerId}${qs ? `?${qs}` : ''}`
    );
  },
  getTrialBalance: (params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<TrialBalanceReport>(
      `/api/accounting/reports/trial-balance${qs ? `?${qs}` : ''}`
    );
  },
  getProfitAndLoss: (params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<ProfitAndLossReport>(
      `/api/accounting/reports/profit-and-loss${qs ? `?${qs}` : ''}`
    );
  },
  getBalanceSheet: (params?: { asOfDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.asOfDate) searchParams.append('asOfDate', params.asOfDate);
    const qs = searchParams.toString();
    return request<BalanceSheetReport>(
      `/api/accounting/reports/balance-sheet${qs ? `?${qs}` : ''}`
    );
  },
  getCashBook: (params?: { ledgerId?: string; fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.ledgerId) searchParams.append('ledgerId', params.ledgerId);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<CashBankBookReport>(
      `/api/accounting/reports/cash-book${qs ? `?${qs}` : ''}`
    );
  },
  getBankBook: (params?: { ledgerId?: string; fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.ledgerId) searchParams.append('ledgerId', params.ledgerId);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<CashBankBookReport>(
      `/api/accounting/reports/bank-book${qs ? `?${qs}` : ''}`
    );
  },

  // Batch 9: Fiscal Period Management
  getFiscalPeriods: () => request<FiscalPeriodItem[]>('/api/accounting/fiscal-periods'),
  createFiscalPeriod: (data: CreateFiscalPeriodRequest) =>
    request<FiscalPeriodItem>('/api/accounting/fiscal-periods', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  generateFiscalYearPeriods: (data: GenerateFiscalYearPeriodsRequest) =>
    request<FiscalPeriodItem[]>('/api/accounting/fiscal-periods/generate-year', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getFiscalPeriodBlockers: (id: string) =>
    request<FiscalPeriodBlockerSummary>(
      `/api/accounting/fiscal-periods/${encodeURIComponent(id)}/blockers`
    ),
  closeFiscalPeriod: (id: string, reason?: string) =>
    request<FiscalPeriodItem>(
      `/api/accounting/fiscal-periods/${encodeURIComponent(id)}/close`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),
  reopenFiscalPeriod: (id: string, reason: string) =>
    request<FiscalPeriodItem>(
      `/api/accounting/fiscal-periods/${encodeURIComponent(id)}/reopen`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),
  lockFiscalPeriod: (id: string, reason?: string) =>
    request<FiscalPeriodItem>(
      `/api/accounting/fiscal-periods/${encodeURIComponent(id)}/lock`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  // Batch 9: Extended Financial Reports
  getDayBook: (params?: {
    fromDate?: string;
    toDate?: string;
    sourceModule?: JournalSourceModule;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.sourceModule) searchParams.append('sourceModule', params.sourceModule);
    if (params?.page !== undefined) searchParams.append('page', String(params.page));
    if (params?.limit !== undefined) searchParams.append('limit', String(params.limit));
    const qs = searchParams.toString();
    return request<DayBookReport>(`/api/accounting/reports/day-book${qs ? `?${qs}` : ''}`);
  },
  getReceivablesAging: (params?: { asOfDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.asOfDate) searchParams.append('asOfDate', params.asOfDate);
    const qs = searchParams.toString();
    return request<CustomerReceivablesAgingReport>(
      `/api/accounting/reports/receivables-aging${qs ? `?${qs}` : ''}`
    );
  },
  getSupplierPayables: (params?: { asOfDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.asOfDate) searchParams.append('asOfDate', params.asOfDate);
    const qs = searchParams.toString();
    return request<SupplierPayablesReport>(
      `/api/accounting/reports/supplier-payables${qs ? `?${qs}` : ''}`
    );
  },
  getSalesTaxSummary: (params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<SalesTaxSummaryReport>(
      `/api/accounting/reports/sales-tax-summary${qs ? `?${qs}` : ''}`
    );
  },
  getFinancialIntegrity: (params?: { asOfDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.asOfDate) searchParams.append('asOfDate', params.asOfDate);
    const qs = searchParams.toString();
    return request<FinancialIntegrityDiagnosticsReport>(
      `/api/accounting/reports/financial-integrity${qs ? `?${qs}` : ''}`
    );
  },
  downloadReportExport: (reportType: ReportExportType, params: ReportExportQueryParams) => {
    const searchParams = new URLSearchParams();
    searchParams.append('format', params.format);
    if (params.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params.toDate) searchParams.append('toDate', params.toDate);
    if (params.asOfDate) searchParams.append('asOfDate', params.asOfDate);
    if (params.ledgerId) searchParams.append('ledgerId', params.ledgerId);
    if (params.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params.sourceModule) searchParams.append('sourceModule', params.sourceModule);
    if (params.action) searchParams.append('action', params.action);
    if (params.entity) searchParams.append('entity', params.entity);
    if (params.severity) searchParams.append('severity', params.severity);
    if (params.userId) searchParams.append('userId', params.userId);
    if (params.correlationId) searchParams.append('correlationId', params.correlationId);
    return requestBlob(
      `/api/reports/export/${encodeURIComponent(reportType)}?${searchParams.toString()}`,
      { method: 'GET' }
    );
  },

  // ==========================================
  // Phase 5: Customers, Quotations, Invoices & Receipts
  // ==========================================

  // Customers
  getCustomers: (params?: { search?: string; isActive?: boolean }) => {
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.append('search', params.search);
    if (params?.isActive !== undefined) searchParams.append('isActive', String(params.isActive));
    const qs = searchParams.toString();
    return request<CustomerItem[]>(`/api/customers${qs ? `?${qs}` : ''}`);
  },
  getCustomer: (id: string) => request<CustomerItem>(`/api/customers/${id}`),
  checkCustomerDuplicates: (data: {
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    taxId?: string | null;
    excludeId?: string;
  }) =>
    request<{ duplicates: CustomerDuplicateMatch[] }>('/api/customers/check-duplicates', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  createCustomer: (data: CreateCustomerRequest) =>
    request<CustomerItem>('/api/customers', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateCustomer: (id: string, data: UpdateCustomerRequest) =>
    request<CustomerItem>(`/api/customers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deleteCustomer: (id: string) =>
    request<DeleteCustomerResponse>(`/api/customers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Quotations
  getQuotations: (params?: {
    status?: QuotationStatus;
    customerId?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.customerId) searchParams.append('customerId', params.customerId);
    if (params?.search) searchParams.append('search', params.search);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<QuotationItem[]>(`/api/quotations${qs ? `?${qs}` : ''}`);
  },
  getQuotation: (id: string) => request<QuotationItem>(`/api/quotations/${id}`),
  createQuotation: (data: CreateQuotationRequest, idempotencyKey?: string) =>
    request<QuotationItem>('/api/quotations', {
      method: 'POST',
      ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      body: JSON.stringify(data),
    }),
  updateQuotation: (id: string, data: UpdateQuotationRequest) =>
    request<QuotationItem>(`/api/quotations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  updateQuotationStatus: (id: string, status: QuotationStatus) =>
    request<QuotationItem>(`/api/quotations/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),
  deleteQuotation: (id: string) =>
    request<SoftDeleteQuotationResponse>(`/api/quotations/${id}`, {
      method: 'DELETE',
    }),
  convertQuotationToInvoice: (id: string, idempotencyKey?: string) =>
    request<InvoiceItem>(`/api/quotations/${id}/convert-to-invoice`, {
      method: 'POST',
      ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
    }),

  // Invoices & Billing
  getInvoices: (params?: {
    status?: InvoiceStatus;
    customerId?: string;
    search?: string;
    fromDate?: string;
    toDate?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.customerId) searchParams.append('customerId', params.customerId);
    if (params?.search) searchParams.append('search', params.search);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<InvoiceItem[]>(`/api/invoices${qs ? `?${qs}` : ''}`);
  },
  getInvoice: (id: string) => request<InvoiceItem>(`/api/invoices/${id}`),
  createInvoice: (data: CreateInvoiceRequest) =>
    request<InvoiceItem>('/api/invoices', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateInvoice: (id: string, data: UpdateInvoiceRequest) =>
    request<InvoiceItem>(`/api/invoices/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  issueInvoice: (id: string, data?: IssueInvoiceRequest) =>
    request<InvoiceItem>(`/api/invoices/${id}/issue`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
  voidInvoice: (id: string, reason: string) =>
    request<InvoiceItem>(`/api/invoices/${id}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Customer Receipts
  getReceiptEligibleLedgers: () =>
    request<ReceiptEligibleLedgersResponse>('/api/receipts/eligible-ledgers'),
  getReceipts: (params?: {
    customerId?: string;
    status?: ReceiptStatus;
    fromDate?: string;
    toDate?: string;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.customerId) searchParams.append('customerId', params.customerId);
    if (params?.status) searchParams.append('status', params.status);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<CustomerReceiptItem[]>(`/api/receipts${qs ? `?${qs}` : ''}`);
  },
  getReceipt: (id: string) => request<CustomerReceiptItem>(`/api/receipts/${id}`),
  createReceipt: (data: CreateCustomerReceiptRequest) =>
    request<CustomerReceiptItem>('/api/receipts', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  voidReceipt: (id: string, reason: string) =>
    request<CustomerReceiptItem>(`/api/receipts/${id}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // General Payment Vouchers (Phase 2)
  getPaymentVoucherEligibleLedgers: (category: PaymentVoucherCategory) =>
    request<PaymentVoucherEligibleLedgersResponse>(
      `/api/payment-vouchers/eligible-ledgers?category=${encodeURIComponent(category)}`
    ),
  getPaymentVouchers: (params?: {
    status?: PaymentVoucherStatus;
    category?: PaymentVoucherCategory;
    paidToLedgerId?: string;
    bankAccountId?: string;
    fromDate?: string;
    toDate?: string;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.category) searchParams.append('category', params.category);
    if (params?.paidToLedgerId) searchParams.append('paidToLedgerId', params.paidToLedgerId);
    if (params?.bankAccountId) searchParams.append('bankAccountId', params.bankAccountId);
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<PaymentVoucherItem[]>(`/api/payment-vouchers${qs ? `?${qs}` : ''}`);
  },
  getPaymentVoucher: (id: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}`),
  createPaymentVoucher: (data: CreatePaymentVoucherRequest) =>
    request<PaymentVoucherItem>('/api/payment-vouchers', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updatePaymentVoucher: (id: string, data: UpdatePaymentVoucherRequest) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  approvePaymentVoucher: (id: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
    }),
  returnPaymentVoucherToDraft: (id: string, reason: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}/return-to-draft`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  cancelPaymentVoucher: (id: string, reason: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  postPaymentVoucher: (id: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}/post`, {
      method: 'POST',
    }),
  reversePaymentVoucher: (id: string, reason: string) =>
    request<PaymentVoucherItem>(`/api/payment-vouchers/${encodeURIComponent(id)}/reverse`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),

  // Employee Advance Allocations (Phase 5E-B2-B)
  getEligibleAdvanceVouchers: () =>
    request<EligibleAdvanceVoucherOption[]>('/api/advance-allocations/eligible-vouchers'),
  getAdvanceAllocationEmployees: (params?: {
    search?: string;
    branchId?: string;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.search) searchParams.append('search', params.search);
    if (params?.branchId) searchParams.append('branchId', params.branchId);
    if (params?.page) searchParams.append('page', String(params.page));
    if (params?.limit) searchParams.append('limit', String(params.limit));
    const qs = searchParams.toString();
    return request<AdvanceAllocationEmployeeLookupResponse>(
      `/api/advance-allocations/employees${qs ? `?${qs}` : ''}`
    );
  },
  getAdvanceAllocations: (params?: {
    status?: EmployeeAdvanceAllocationStatus;
    employeeId?: string;
    paymentVoucherId?: string;
    paymentVoucherLineId?: string;
    advanceLedgerId?: string;
    branchId?: string;
    search?: string;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params?.paymentVoucherId) searchParams.append('paymentVoucherId', params.paymentVoucherId);
    if (params?.paymentVoucherLineId) {
      searchParams.append('paymentVoucherLineId', params.paymentVoucherLineId);
    }
    if (params?.advanceLedgerId) searchParams.append('advanceLedgerId', params.advanceLedgerId);
    if (params?.branchId) searchParams.append('branchId', params.branchId);
    if (params?.search) searchParams.append('search', params.search);
    const qs = searchParams.toString();
    return request<EmployeeAdvanceAllocationItem[]>(`/api/advance-allocations${qs ? `?${qs}` : ''}`);
  },
  getAdvanceAllocation: (id: string) =>
    request<EmployeeAdvanceAllocationDetail>(`/api/advance-allocations/${encodeURIComponent(id)}`),
  createAdvanceAllocation: (data: CreateEmployeeAdvanceAllocationRequest) =>
    request<EmployeeAdvanceAllocationItem>('/api/advance-allocations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  approveAdvanceAllocation: (id: string) =>
    request<EmployeeAdvanceAllocationItem>(
      `/api/advance-allocations/${encodeURIComponent(id)}/approve`,
      { method: 'POST' }
    ),
  releaseAdvanceAllocation: (id: string, reason: string) =>
    request<EmployeeAdvanceAllocationItem>(
      `/api/advance-allocations/${encodeURIComponent(id)}/release`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),
  voidAdvanceAllocation: (id: string, reason: string) =>
    request<EmployeeAdvanceAllocationItem>(
      `/api/advance-allocations/${encodeURIComponent(id)}/void`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),

  // Departments (Phase 6)
  getDepartments: (includeInactive = false) =>
    request<DepartmentItem[]>(`/api/departments${includeInactive ? '?includeInactive=true' : ''}`),
  getDepartment: (id: string) => request<DepartmentItem>(`/api/departments/${id}`),
  createDepartment: (data: CreateDepartmentRequest) =>
    request<DepartmentItem>('/api/departments', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateDepartment: (id: string, data: UpdateDepartmentRequest) =>
    request<DepartmentItem>(`/api/departments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deactivateDepartment: (id: string) =>
    request<DepartmentItem>(`/api/departments/${id}/deactivate`, {
      method: 'POST',
    }),

  // Designations (Phase 6)
  getDesignations: (includeInactive = false) =>
    request<DesignationItem[]>(`/api/designations${includeInactive ? '?includeInactive=true' : ''}`),
  getDesignation: (id: string) => request<DesignationItem>(`/api/designations/${id}`),
  createDesignation: (data: CreateDesignationRequest) =>
    request<DesignationItem>('/api/designations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateDesignation: (id: string, data: UpdateDesignationRequest) =>
    request<DesignationItem>(`/api/designations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deactivateDesignation: (id: string) =>
    request<DesignationItem>(`/api/designations/${id}/deactivate`, {
      method: 'POST',
    }),

  // Employees (Phase 6)
  getEmployees: (params?: {
    departmentId?: string;
    designationId?: string;
    branchId?: string;
    status?: EmployeeStatus;
    search?: string;
    fromJoiningDate?: string;
    toJoiningDate?: string;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.departmentId) searchParams.append('departmentId', params.departmentId);
    if (params?.designationId) searchParams.append('designationId', params.designationId);
    if (params?.branchId) searchParams.append('branchId', params.branchId);
    if (params?.status) searchParams.append('status', params.status);
    if (params?.search) searchParams.append('search', params.search);
    if (params?.fromJoiningDate) searchParams.append('fromJoiningDate', params.fromJoiningDate);
    if (params?.toJoiningDate) searchParams.append('toJoiningDate', params.toJoiningDate);
    if (params?.page) searchParams.append('page', params.page.toString());
    if (params?.limit) searchParams.append('limit', params.limit.toString());
    const qs = searchParams.toString();
    return request<{ items: EmployeeItem[]; total: number; page: number; limit: number }>(
      `/api/employees${qs ? `?${qs}` : ''}`
    );
  },
  getEmployee: (id: string) => request<EmployeeItem>(`/api/employees/${id}`),
  getEmployeeSelf: () => request<EmployeeItem>('/api/employees/self'),
  getMyEmployeeStatement: (params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<EmployeeAccountStatementReport>(
      `/api/employees/self/statement${qs ? `?${qs}` : ''}`
    );
  },
  getEmployeeStatement: (employeeId: string, params?: { fromDate?: string; toDate?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.fromDate) searchParams.append('fromDate', params.fromDate);
    if (params?.toDate) searchParams.append('toDate', params.toDate);
    const qs = searchParams.toString();
    return request<EmployeeAccountStatementReport>(
      `/api/employees/${encodeURIComponent(employeeId)}/statement${qs ? `?${qs}` : ''}`
    );
  },
  getEmployeeBiometricOptions: () =>
    request<BiometricTerminalEnrollmentOptionsResponse>('/api/employees/biometric-options'),
  createEmployee: (data: CreateEmployeeRequest) =>
    request<EmployeeItem>('/api/employees', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateEmployee: (id: string, data: UpdateEmployeeRequest) =>
    request<EmployeeItem>(`/api/employees/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  activateEmployee: (id: string) =>
    request<EmployeeItem>(`/api/employees/${id}/activate`, {
      method: 'POST',
    }),
  saveEmployeeBiometricMappings: (id: string, mappings: EmployeeBiometricMappingInput[]) =>
    request<{ employee: EmployeeItem; reconciliation: PunchReconciliationResponse }>(
      `/api/employees/${id}/biometric-mappings`,
      {
        method: 'PUT',
        body: JSON.stringify({ mappings }),
      }
    ),
  deactivateEmployee: (id: string) =>
    request<EmployeeItem>(`/api/employees/${id}/deactivate`, {
      method: 'POST',
    }),
  resignEmployee: (id: string, data: ResignEmployeeRequest) =>
    request<EmployeeItem>(`/api/employees/${id}/resign`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  rehireEmployee: (previousEmployeeId: string, data: RehireEmployeeRequest) =>
    request<RehireEmployeeResponse>(`/api/employees/${previousEmployeeId}/rehire`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getEmployeeEmploymentHistory: (id: string) =>
    request<EmploymentHistoryPeriodItem[]>(`/api/employees/${id}/employment-history`),
  createEmployeeLogin: (id: string, data: CreateEmployeeLoginRequest) =>
    request<EmployeeItem>(`/api/employees/${id}/login`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  toggleEmployeeLoginStatus: (id: string, isActive: boolean) =>
    request<EmployeeItem>(`/api/employees/${id}/login/status`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive }),
    }),
  linkEmployeeLedger: (id: string, data: LinkEmployeeLedgerRequest) =>
    request<EmployeeItem>(`/api/employees/${id}/ledger`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getMyEmployeeSalaries: () =>
    request<SalaryRevisionItem[]>('/api/employees/self/salaries'),
  getEmployeeSalaries: (id: string) =>
    request<SalaryRevisionItem[]>(`/api/employees/${id}/salaries`),
  createSalaryRevision: (id: string, data: CreateSalaryRevisionRequest) =>
    request<SalaryRevisionItem>(`/api/employees/${id}/salaries`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getEmployeeWorkPolicies: (id: string) =>
    request<EmployeeWorkPolicyRevisionItem[]>(`/api/employees/${id}/work-policies`),
  createEmployeeWorkPolicyRevision: (id: string, data: CreateEmployeeWorkPolicyRevisionRequest) =>
    request<{
      employee: EmployeeItem;
      revisions: EmployeeWorkPolicyRevisionItem[];
      workPolicyEffectiveFrom: string | null;
      allowanceEffectiveFrom: string | null;
    }>(`/api/employees/${id}/work-policies`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // ==========================================
  // Phase 7.1 Shifts & Attendance
  // ==========================================
  getShifts: (includeInactive = false) =>
    request<ShiftItem[]>(`/api/shifts${includeInactive ? '?includeInactive=true' : ''}`),
  getShift: (id: string) => request<ShiftItem>(`/api/shifts/${id}`),
  createShift: (data: CreateShiftRequest) =>
    request<ShiftItem>('/api/shifts', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateShift: (id: string, data: UpdateShiftRequest) =>
    request<ShiftItem>(`/api/shifts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deactivateShift: (id: string) =>
    request<ShiftItem>(`/api/shifts/${id}/deactivate`, {
      method: 'POST',
    }),

  getAttendance: (params?: {
    employeeId?: string;
    status?: AttendanceStatus;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params?.status) searchParams.append('status', params.status);
    if (params?.startDate) searchParams.append('startDate', params.startDate);
    if (params?.endDate) searchParams.append('endDate', params.endDate);
    if (params?.page) searchParams.append('page', params.page.toString());
    if (params?.limit) searchParams.append('limit', params.limit.toString());
    const qs = searchParams.toString();
    return request<{ items: AttendanceItem[]; total: number; page: number; limit: number }>(
      `/api/attendance${qs ? `?${qs}` : ''}`
    );
  },
  getAttendanceById: (id: string) => request<AttendanceItem>(`/api/attendance/${id}`),
  createAttendance: (data: CreateAttendanceRequest) =>
    request<AttendanceItem>('/api/attendance', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateAttendance: (id: string, data: UpdateAttendanceRequest) =>
    request<AttendanceItem>(`/api/attendance/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getLogoutSummary: (employeeId?: string) =>
    request<WorkingHoursSummary>(`/api/attendance/logout-summary${employeeId ? `?employeeId=${employeeId}` : ''}`),
  getOnlineEmployees: (params?: { branchId?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.branchId && params.branchId !== 'ALL') {
      searchParams.append('branchId', params.branchId);
    }
    const qs = searchParams.toString();
    return request<OnlineEmployeesResponse>(`/api/attendance/online${qs ? `?${qs}` : ''}`, {
      cache: 'no-store',
    });
  },
  getAdminNotifications: () =>
    request<{ items: AdminNotificationItem[]; total: number }>('/api/attendance/admin-notifications'),

  // ==========================================
  // Phase 12B Batch 1: Unified Persistent In-App Notifications
  // ==========================================
  getNotifications: (params?: {
    limit?: number;
    offset?: number;
    includeDismissed?: boolean;
    unreadOnly?: boolean;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.limit !== undefined) searchParams.append('limit', String(params.limit));
    if (params?.offset !== undefined) searchParams.append('offset', String(params.offset));
    if (params?.includeDismissed !== undefined) {
      searchParams.append('includeDismissed', String(params.includeDismissed));
    }
    if (params?.unreadOnly !== undefined) {
      searchParams.append('unreadOnly', String(params.unreadOnly));
    }
    const qs = searchParams.toString();
    return request<NotificationListResponse>(`/api/notifications${qs ? `?${qs}` : ''}`);
  },
  getUnreadNotificationCount: () =>
    request<NotificationUnreadCountResponse>('/api/notifications/unread-count'),
  markNotificationRead: (id: string) =>
    request<NotificationMutationResponse>(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: 'POST',
    }),
  markAllNotificationsRead: () =>
    request<NotificationReadAllResponse>('/api/notifications/read-all', {
      method: 'POST',
    }),
  dismissNotification: (id: string) =>
    request<NotificationMutationResponse>(`/api/notifications/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
    }),

  // ==========================================
  // Phase 7.2 Leave Management
  // ==========================================
  getLeaveTypes: (includeInactive = false) =>
    request<LeaveTypeItem[]>(`/api/leave/types${includeInactive ? '?includeInactive=true' : ''}`),
  getLeaveType: (id: string) => request<LeaveTypeItem>(`/api/leave/types/${id}`),
  createLeaveType: (data: CreateLeaveTypeRequest) =>
    request<LeaveTypeItem>('/api/leave/types', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateLeaveType: (id: string, data: UpdateLeaveTypeRequest) =>
    request<LeaveTypeItem>(`/api/leave/types/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  deactivateLeaveType: (id: string) =>
    request<LeaveTypeItem>(`/api/leave/types/${id}/deactivate`, {
      method: 'POST',
    }),

  getLeaveSummary: (params?: { employeeId?: string; year?: number; month?: number }) => {
    const searchParams = new URLSearchParams();
    if (params?.employeeId) searchParams.append("employeeId", params.employeeId);
    if (params?.year) searchParams.append("year", params.year.toString());
    if (params?.month) searchParams.append("month", params.month.toString());
    const qs = searchParams.toString();
    return request<MonthlyLeaveSummary>(`/api/leave/summary${qs ? `?${qs}` : ""}`);
  },
  getLeaveRequests: (params?: {
    employeeId?: string;
    leaveTypeId?: string;
    status?: LeaveStatus;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params?.leaveTypeId) searchParams.append('leaveTypeId', params.leaveTypeId);
    if (params?.status) searchParams.append('status', params.status);
    if (params?.startDate) searchParams.append('startDate', params.startDate);
    if (params?.endDate) searchParams.append('endDate', params.endDate);
    if (params?.page) searchParams.append('page', params.page.toString());
    if (params?.limit) searchParams.append('limit', params.limit.toString());
    const qs = searchParams.toString();
    return request<{ items: LeaveRequestItem[]; total: number; page: number; limit: number }>(
      `/api/leave/requests${qs ? `?${qs}` : ''}`
    );
  },
  getLeaveRequest: (id: string) => request<LeaveRequestItem>(`/api/leave/requests/${id}`),
  submitLeaveRequest: (data: CreateLeaveRequestInput) =>
    request<LeaveRequestItem>('/api/leave/requests', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  approveLeaveRequest: (id: string) =>
    request<LeaveRequestItem>(`/api/leave/requests/${id}/approve`, {
      method: 'POST',
    }),
  rejectLeaveRequest: (id: string, data?: ReviewLeaveRequestInput) =>
    request<LeaveRequestItem>(`/api/leave/requests/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  // ==========================================
  // Phase 7.3 & 7.3B Payroll Management & Self-Service
  // ==========================================
  getPayrollPeriods: (params?: { year?: number; status?: PayrollStatus }) => {
    const searchParams = new URLSearchParams();
    if (params?.year) searchParams.append('year', params.year.toString());
    if (params?.status) searchParams.append('status', params.status);
    const qs = searchParams.toString();
    return request<PayrollPeriodItem[]>(`/api/payroll/periods${qs ? `?${qs}` : ''}`);
  },
  getPayrollPeriod: (id: string) => request<PayrollPeriodItem>(`/api/payroll/periods/${id}`),
  createPayrollPeriod: (data: CreatePayrollPeriodRequest) =>
    request<PayrollPeriodItem>('/api/payroll/periods', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  processPayrollPeriod: (id: string) =>
    request<PayrollPeriodItem>(`/api/payroll/periods/${id}/process`, {
      method: 'POST',
    }),
  approvePayrollAccounts: (id: string, data?: ApprovePayrollAccountsRequest) =>
    request<PayrollPeriodItem>(`/api/payroll/periods/${id}/approve-accounts`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
  postPayrollPeriod: (id: string, data?: PostPayrollRequest) =>
    request<PayrollPeriodItem>(`/api/payroll/periods/${id}/post`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
  cancelPayrollPeriod: (id: string) =>
    request<PayrollPeriodItem>(`/api/payroll/periods/${id}/cancel`, {
      method: 'POST',
    }),
  getPeriodPayslips: (periodId: string, params?: { employeeId?: string; status?: PayslipStatus }) => {
    const searchParams = new URLSearchParams();
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params?.status) searchParams.append('status', params.status);
    const qs = searchParams.toString();
    return request<PayslipItem[]>(`/api/payroll/periods/${periodId}/payslips${qs ? `?${qs}` : ''}`);
  },
  getPayslip: (id: string) => request<PayslipItem>(`/api/payroll/payslips/${id}`),
  getMyPayslips: (params?: { year?: number }) => {
    const searchParams = new URLSearchParams();
    if (params?.year) searchParams.append('year', params.year.toString());
    const qs = searchParams.toString();
    return request<PayslipItem[]>(`/api/payroll/my-payslips${qs ? `?${qs}` : ''}`);
  },

  // ==========================================
  // Phase 8.1 Biometric LAN Bridge & Terminals
  // ==========================================
  getBiometricDevices: (params?: { status?: BiometricTerminalStatus; includeInactive?: boolean }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.includeInactive) searchParams.append('includeInactive', 'true');
    const qs = searchParams.toString();
    return request<BiometricTerminalItem[]>(`/api/biometric/devices${qs ? `?${qs}` : ''}`);
  },
  createBiometricTerminal: (data: CreateBiometricTerminalRequest) =>
    request<CreateBiometricTerminalResponse>('/api/biometric/devices', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateBiometricTerminal: (id: string, data: UpdateBiometricTerminalRequest) =>
    request<BiometricTerminalItem>(`/api/biometric/devices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getBranches: (params?: { includeInactive?: boolean }) => {
    const searchParams = new URLSearchParams();
    if (params?.includeInactive) searchParams.append('includeInactive', 'true');
    const qs = searchParams.toString();
    return request<CompanyBranchItem[]>(`/api/branches${qs ? `?${qs}` : ''}`, {
      cache: 'no-store',
    });
  },
  createBranch: (data: CreateBranchRequest) =>
    request<CompanyBranchItem>('/api/branches', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateBranch: (id: string, data: UpdateBranchRequest) =>
    request<CompanyBranchItem>(`/api/branches/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getMultiBranchSummary: (params?: { reportDate?: string; branchId?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.reportDate) searchParams.append('reportDate', params.reportDate);
    if (params?.branchId && params.branchId !== 'ALL') {
      searchParams.append('branchId', params.branchId);
    }
    const qs = searchParams.toString();
    return request<MultiBranchSummaryResponse>(
      `/api/biometric/multi-branch/summary${qs ? `?${qs}` : ''}`,
      { cache: 'no-store' }
    );
  },
  deactivateBiometricDevice: (id: string) =>
    request<{ success: boolean; terminal: BiometricTerminalItem }>(`/api/biometric/devices/${id}/deactivate`, {
      method: 'POST',
    }),
  rotateBiometricDeviceKey: (id: string) =>
    request<{ success: boolean; terminal: BiometricTerminalItem; apiKey: string }>(`/api/biometric/devices/${id}/rotate-key`, {
      method: 'POST',
    }),
  testBiometricDeviceConnection: (id: string) =>
    request<TestBiometricConnectionResponse>(`/api/biometric/devices/${id}/test-connection`, {
      method: 'POST',
    }),
  triggerBiometricDeviceSync: (id: string, data?: Omit<PunchReconciliationOptions, 'terminalId'>) =>
    request<TriggerTerminalSyncResponse>(`/api/biometric/devices/${id}/sync`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
  syncBiometricTerminalUsers: (id: string) =>
    request<TriggerTerminalUserSyncResponse>(`/api/biometric/devices/${id}/sync-users`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getBiometricUserSyncStatus: (id: string) =>
    request<TerminalUserSyncStatusResponse>(`/api/biometric/devices/${id}/user-sync-status`),
  getBiometricTerminalDeviceUsers: (id: string) =>
    request<DeviceEnrolledUserItem[]>(`/api/biometric/devices/${id}/users`),
  sendTerminalHeartbeat: (apiKey: string, data?: TerminalHeartbeatRequest) =>
    request<TerminalHeartbeatResponse>('/api/biometric/heartbeat', {
      method: 'POST',
      headers: {
        'X-Device-Api-Key': apiKey,
      },
      body: JSON.stringify(data || {}),
    }),
  submitBiometricPunches: (apiKey: string, data: BatchPunchSubmissionRequest) =>
    request<BatchPunchSubmissionResponse>('/api/biometric/punches', {
      method: 'POST',
      headers: {
        'X-Device-Api-Key': apiKey,
      },
      body: JSON.stringify(data),
    }),

  // Phase 8.2 & 8.3 Biometric Punch Reconciliation & Sync
  getBiometricPunches: (params?: {
    syncStatus?: PunchSyncStatus;
    terminalId?: string;
    matchedEmployeeId?: string;
    userEnrollmentId?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.syncStatus) searchParams.append('syncStatus', params.syncStatus);
    if (params?.terminalId) searchParams.append('terminalId', params.terminalId);
    if (params?.matchedEmployeeId) searchParams.append('matchedEmployeeId', params.matchedEmployeeId);
    if (params?.userEnrollmentId) searchParams.append('userEnrollmentId', params.userEnrollmentId);
    if (params?.startDate) searchParams.append('startDate', params.startDate);
    if (params?.endDate) searchParams.append('endDate', params.endDate);
    if (params?.page) searchParams.append('page', params.page.toString());
    if (params?.limit) searchParams.append('limit', params.limit.toString());
    const qs = searchParams.toString();
    return request<{ items: RawPunchLogItem[]; total: number; page: number; limit: number }>(
      `/api/biometric/punches${qs ? `?${qs}` : ''}`,
      { cache: 'no-store' }
    );
  },
  getBiometricEnrollments: (params?: { terminalId?: string; employeeId?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.terminalId) searchParams.append('terminalId', params.terminalId);
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    const qs = searchParams.toString();
    return request<
      Array<
        EmployeeBiometricMappingItem & {
          employeeCode?: string | null;
          employeeName?: string | null;
          employeeStatus?: EmployeeStatus | null;
        }
      >
    >(`/api/biometric/enrollments${qs ? `?${qs}` : ''}`);
  },
  triggerBiometricSync: (data?: PunchReconciliationOptions) =>
    request<PunchReconciliationResponse>('/api/biometric/sync', {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),
  getBiometricSyncSummary: () =>
    request<PunchSyncSummaryResponse>('/api/biometric/sync/summary', { cache: 'no-store' }),

  // ==========================================
  // Stage 2.2 Employee Expense Claims & Reimbursements
  // ==========================================
  getExpenseClaims: (params?: {
    status?: ExpenseClaimStatus;
    employeeId?: string;
    departmentId?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
    queue?: 'self' | 'manager' | 'accounts';
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.status) searchParams.append('status', params.status);
    if (params?.employeeId) searchParams.append('employeeId', params.employeeId);
    if (params?.departmentId) searchParams.append('departmentId', params.departmentId);
    if (params?.startDate) searchParams.append('startDate', params.startDate);
    if (params?.endDate) searchParams.append('endDate', params.endDate);
    if (params?.search) searchParams.append('search', params.search);
    if (params?.queue) searchParams.append('queue', params.queue);
    const qs = searchParams.toString();
    return request<ExpenseClaimItem[]>(`/api/expenses/claims${qs ? `?${qs}` : ''}`);
  },
  getExpenseClaim: (id: string) => request<ExpenseClaimItem>(`/api/expenses/claims/${id}`),
  createExpenseClaim: (data: CreateExpenseClaimRequest) =>
    request<ExpenseClaimItem>('/api/expenses/claims', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateExpenseClaim: (id: string, data: UpdateExpenseClaimRequest) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  submitExpenseClaim: (id: string) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}/submit`, {
      method: 'POST',
    }),
  cancelExpenseClaim: (id: string, reason?: string) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  reviewExpenseClaimAsManager: (id: string, data: ReviewExpenseClaimRequest) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}/manager-review`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  reviewExpenseClaimAsAccounts: (id: string, data: ReviewExpenseClaimRequest) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}/accounts-review`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  payExpenseClaim: (id: string, data: PayExpenseClaimRequest) =>
    request<ExpenseClaimItem>(`/api/expenses/claims/${id}/pay`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  uploadExpenseAttachment: (data: { fileName: string; mimeType: string; dataBase64: string }, claimId?: string) =>
    request<ExpenseClaimAttachmentItem>(`/api/expenses/attachments${claimId ? `?claimId=${claimId}` : ''}`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  getExpenseCapabilities: () =>
    request<ExpenseCapabilitiesResponse>('/api/expenses/capabilities'),
  getExpenseSummaryReport: () =>
    request<ExpenseSummaryReport>('/api/expenses/reports/summary'),

  // ==========================================
  // Document Export (PDF & Word .docx)
  // ==========================================
  exportDocumentPdf: (data: {
    document: UnifiedExportableDocumentPayload;
    layoutOverride?: DocumentPrintLayoutConfig;
    isDraftPreview?: boolean;
    isDesignerSample?: boolean;
    copyLabel?: 'ORIGINAL' | 'DUPLICATE' | null;
    includePaymentQr?: boolean;
  }) => {
    const rawId = (data.document?.data as { id?: unknown } | undefined)?.id;
    const hasPersistedId = typeof rawId === 'string' && rawId.trim().length > 0;
    const effectiveIsDesignerSample = data.isDesignerSample === true && !hasPersistedId;
    const payload = {
      ...data,
      isDraftPreview: data.isDraftPreview === true,
      ...(effectiveIsDesignerSample ? { isDesignerSample: true } : { isDesignerSample: undefined }),
    };
    return requestBlob('/api/documents/export/pdf', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  exportDocumentDocx: (data: {
    document: UnifiedExportableDocumentPayload;
    layoutOverride?: DocumentPrintLayoutConfig;
    isDraftPreview?: boolean;
    isDesignerSample?: boolean;
    copyLabel?: 'ORIGINAL' | 'DUPLICATE' | null;
    includePaymentQr?: boolean;
  }) => {
    const rawId = (data.document?.data as { id?: unknown } | undefined)?.id;
    const hasPersistedId = typeof rawId === 'string' && rawId.trim().length > 0;
    const effectiveIsDesignerSample = data.isDesignerSample === true && !hasPersistedId;
    const payload = {
      ...data,
      isDraftPreview: data.isDraftPreview === true,
      ...(effectiveIsDesignerSample ? { isDesignerSample: true } : { isDesignerSample: undefined }),
    };
    return requestBlob('/api/documents/export/docx', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  // ==========================================
  // Company Branding Asset Management
  // ==========================================
  getBrandingAssets: () => request<CompanyBrandingAssetsState>('/api/company/branding'),
  uploadCompanyBrandingAsset: (
    assetType: BrandingAssetType,
    data: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
      fallbackPngBase64?: string | null;
    }
  ) =>
    request<BrandingAssetMutationResponse & { profile?: CompanyProfile }>(
      `/api/company/branding/${encodeURIComponent(assetType)}`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    ),
  removeCompanyBrandingAsset: (assetType: BrandingAssetType) =>
    request<BrandingAssetMutationResponse & { profile?: CompanyProfile }>(
      `/api/company/branding/${encodeURIComponent(assetType)}`,
      {
        method: 'DELETE',
      }
    ),

  // ==========================================
  // Phase 11D: Backup Download, Local Upload Verification & Restore
  // ==========================================
  listBackups: () => request<BackupListResponseDto>('/api/backups'),

  createBackup: (data: { passphrase: string; notes?: string | null; pinned?: boolean }) =>
    request<CreateBackupApiResponseDto>('/api/backups', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  verifyBackup: (backupId: string, passphrase: string) =>
    request<VerifyServerBackupResponseDto>(
      `/api/backups/${encodeURIComponent(backupId)}/verify`,
      {
        method: 'POST',
        body: JSON.stringify({ passphrase }),
      }
    ),

  /**
   * Hardened streaming download flow for desktop & mobile browsers:
   * 1. Issues an authenticated `HEAD` preflight request to verify session, live SuperAdmin
   *    authorization, company ownership, archive availability, filename, size, and SHA-256
   *    without buffering any archive bytes or emitting duplicate download audit logs.
   * 2. Dispatches a native browser-streaming same-origin anchor download (`HttpOnly` cookie,
   *    zero JS heap / Blob allocation, zero credentials in URL).
   * 3. Never silently buffers large files (> 64 MB) into `Blob` memory if native navigation
   *    is unavailable; callers receive an explicit `dispatched: false` + safe fallback URL.
   */
  initiateBackupDownload: async (
    backupId: string,
    options?: { signal?: AbortSignal; preferBlobFallback?: boolean }
  ): Promise<BackupDownloadInitiationResult> => {
    const downloadUrl = `/api/backups/${encodeURIComponent(backupId)}/download`;
    let headResponse: Response;
    try {
      headResponse = await fetch(downloadUrl, {
        method: 'HEAD',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'CoreERP',
        },
        signal: options?.signal,
      });
    } catch (err: unknown) {
      if (isDownloadAbortError(err)) {
        throw new ApiError('Backup download was cancelled before starting.', 0, 'DOWNLOAD_CANCELLED');
      }
      throw new ApiError(
        'Unable to connect to CoreERP backend server. Please check if the service is running.',
        0,
        'NETWORK_FAILURE',
        err
      );
    }

    if (!headResponse.ok) {
      throw mapBackupDownloadPreflightError(headResponse);
    }

    const disposition = headResponse.headers.get('Content-Disposition') || '';
    const fileName = parseDownloadDispositionFileName(disposition, backupId);
    const sha256 = headResponse.headers.get('X-Backup-SHA256');
    const rawLen = headResponse.headers.get('Content-Length');
    const parsedLen = rawLen ? Number(rawLen) : NaN;
    const sizeBytes = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null;

    if (options?.signal?.aborted) {
      throw new ApiError('Backup download was cancelled before starting.', 0, 'DOWNLOAD_CANCELLED');
    }

    if (!options?.preferBlobFallback) {
      const dispatched = triggerNativeBrowserDownload(downloadUrl, fileName);
      return {
        dispatched,
        strategy: 'native-stream',
        fileName,
        sha256,
        sizeBytes,
        fallbackUrl: downloadUrl,
      };
    }

    // Explicit small-file fallback only (refuses to buffer large archives into browser memory)
    if (sizeBytes !== null && sizeBytes > MAX_BACKUP_BLOB_FALLBACK_BYTES) {
      throw new ApiError(
        'This backup archive is too large for in-memory browser fallback. Use direct browser download instead.',
        413,
        'LARGE_DOWNLOAD_REQUIRES_NATIVE_STREAM'
      );
    }

    const blobResult = await api.downloadBackup(backupId, { signal: options?.signal });
    const dispatched = triggerBrowserFileDownload(blobResult.blob, blobResult.fileName);
    return {
      dispatched,
      strategy: 'blob-fallback',
      fileName: blobResult.fileName,
      sha256: blobResult.sha256 ?? sha256,
      sizeBytes: blobResult.sizeBytes,
      fallbackUrl: downloadUrl,
    };
  },

  /**
   * Direct Blob fetch helper retained for compatibility and small explicit fallbacks.
   * Refuses to buffer archives larger than `MAX_BACKUP_BLOB_FALLBACK_BYTES` (64 MB) to
   * prevent mobile browser OOM crashes; use `api.initiateBackupDownload()` instead.
   */
  downloadBackup: async (
    backupId: string,
    options?: { signal?: AbortSignal }
  ): Promise<{ blob: Blob; fileName: string; sha256: string | null; sizeBytes: number }> => {
    let response: Response;
    try {
      response = await fetch(`/api/backups/${encodeURIComponent(backupId)}/download`, {
        method: 'GET',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'CoreERP',
        },
        signal: options?.signal,
      });
    } catch (err: unknown) {
      if (isDownloadAbortError(err)) {
        throw new ApiError('Backup download was cancelled.', 0, 'DOWNLOAD_CANCELLED');
      }
      throw new ApiError(
        'Unable to connect to CoreERP backend server. Please check if the service is running.',
        0,
        'NETWORK_FAILURE',
        err
      );
    }

    if (!response.ok) {
      let errorData: ApiErrorResponse | null = null;
      try {
        errorData = (await response.json()) as ApiErrorResponse;
      } catch {
        // Non-JSON response
      }
      const code = errorData?.error?.code || `HTTP_${response.status}`;
      const message = errorData?.error?.message || response.statusText || 'Download failed';
      throw new ApiError(message, response.status, code, errorData?.error?.details);
    }

    const rawLen = response.headers.get('Content-Length');
    const parsedLen = rawLen ? Number(rawLen) : NaN;
    if (Number.isFinite(parsedLen) && parsedLen > MAX_BACKUP_BLOB_FALLBACK_BYTES) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation errors
      }
      throw new ApiError(
        'Backup archive exceeds the safe in-memory download limit. Use native browser streaming download instead.',
        413,
        'LARGE_DOWNLOAD_REQUIRES_NATIVE_STREAM'
      );
    }

    const disposition = response.headers.get('Content-Disposition') || '';
    const rawName = parseDownloadDispositionFileName(disposition, backupId);
    const sha256 = response.headers.get('X-Backup-SHA256');
    const blob = await response.blob();
    return {
      blob,
      fileName: rawName,
      sha256,
      sizeBytes: blob.size,
    };
  },

  deleteBackup: (backupId: string, allowPinned = false) =>
    request<{ deletedArchive: boolean; deletedMeta: boolean }>(
      `/api/backups/${encodeURIComponent(backupId)}${allowPinned ? '?allowPinned=true' : ''}`,
      {
        method: 'DELETE',
      }
    ),

  pruneBackups: (policy?: {
    maxCount?: number;
    maxAgeDays?: number;
    maxTotalBytes?: number;
    minKeepCount?: number;
  }) =>
    request<PruneBackupsResponseDto>('/api/backups/prune', {
      method: 'POST',
      body: JSON.stringify(policy ?? {}),
    }),

  previewServerBackupRestore: (backupId: string, passphrase: string) =>
    request<{ valid: true; preview: RestorePreviewSummaryDto }>(
      `/api/backups/${encodeURIComponent(backupId)}/restore-preview`,
      {
        method: 'POST',
        body: JSON.stringify({ passphrase }),
      }
    ),

  restoreServerBackup: (
    backupId: string,
    data: {
      passphrase: string;
      safetyBackupPassphrase?: string;
      confirmReplaceExisting: true;
      confirmCompanyCode: string;
    }
  ) =>
    request<RestoreExecutionResponseDto>(
      `/api/backups/${encodeURIComponent(backupId)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify(data),
      }
    ),

  verifyUploadedBackup: (file: File, passphrase: string) => {
    const formData = new FormData();
    formData.append('passphrase', passphrase);
    formData.append('backupFile', file, file.name);
    return requestMultipart<BackupUploadVerificationResponseDto>(
      '/api/backups/verify-upload',
      formData
    );
  },

  restoreUploadedBackup: (
    file: File,
    params: {
      passphrase: string;
      safetyBackupPassphrase?: string;
      confirmReplaceExisting: true;
      confirmCompanyCode: string;
    }
  ) => {
    const formData = new FormData();
    formData.append('passphrase', params.passphrase);
    if (params.safetyBackupPassphrase) {
      formData.append('safetyBackupPassphrase', params.safetyBackupPassphrase);
    }
    formData.append('confirmReplaceExisting', 'true');
    formData.append('confirmCompanyCode', params.confirmCompanyCode);
    formData.append('backupFile', file, file.name);
    return requestMultipart<RestoreExecutionResponseDto>('/api/backups/restore-upload', formData);
  },

  verifyFreshInstallBackup: (file: File, passphrase: string) => {
    const formData = new FormData();
    formData.append('passphrase', passphrase);
    formData.append('backupFile', file, file.name);
    return requestMultipart<BackupUploadVerificationResponseDto>(
      '/api/setup/recovery/verify-upload',
      formData
    );
  },

  restoreFreshInstallBackup: (
    file: File,
    passphrase: string,
    confirmFreshInstallRecovery: true
  ) => {
    const formData = new FormData();
    formData.append('passphrase', passphrase);
    formData.append('confirmFreshInstallRecovery', confirmFreshInstallRecovery ? 'true' : 'false');
    formData.append('backupFile', file, file.name);
    return requestMultipart<RestoreExecutionResponseDto>('/api/setup/recovery/restore', formData);
  },
};

