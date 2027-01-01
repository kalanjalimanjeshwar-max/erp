/**
 * Shared Type Definitions and API Contracts
 * Used across Frontend, Backend, and Test suites
 */

import type { DocumentPrintSettings } from './print-settings.js';
import type {
  BrandingAssetType,
  CompanyBrandingAssetItem,
  CompanyBrandingAssetsState,
} from './branding.js';
export type {
  DocumentPrintType,
  PaperSize,
  PageOrientation,
  TitlePlacement,
  LogoPlacement,
  LogoDisplaySize,
  ServiceDescriptionLayout,
  PaymentQrSize,
  PaymentQrPosition,
  BankDetailsPosition,
  DocumentCopyLabel,
  DocumentPrintMargins,
  DocumentPrintLayoutConfig,
  DocumentPrintSettings,
} from './print-settings.js';
export type {
  BrandingAssetType,
  VisualElementKey,
  VisualTextFontWeight,
  VisualTextFontFamily,
  ResizeCornerHandle,
  VisualElementConfig,
  DocumentVisualElements,
  CompanyBrandingAssetItem,
  CompanyBrandingAssetsState,
} from './branding.js';
export type { DocumentLanguage } from './print-translations.js';
export type { CurrencyDisplayMode } from './currency.js';

export type Role = 'SUPER_ADMIN' | 'ADMIN' | 'BRANCH_ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';

export type AuditSeverity = 'INFO' | 'WARN' | 'CRITICAL';

export type FiscalPeriodStatus = 'OPEN' | 'CLOSED' | 'LOCKED';

export type AppModule =
  | 'COMPANY'
  | 'USER'
  | 'ROLE_PERMISSION'
  | 'AUDIT_LOG'
  | 'FISCAL_PERIOD'
  | 'CURRENCY'
  | 'ACCOUNTING'
  | 'QUOTATION'
  | 'CUSTOMER'
  | 'INVOICE'
  | 'RECEIPT'
  | 'PAYMENT_VOUCHER'
  | 'EMPLOYEE'
  | 'DEPARTMENT'
  | 'DESIGNATION'
  | 'PAYROLL'
  | 'FINAL_SETTLEMENT'
  | 'ATTENDANCE'
  | 'BIOMETRIC'
  | 'EXPENSE';

export type AppAction = 'VIEW' | 'CREATE' | 'EDIT' | 'APPROVE' | 'DEACTIVATE' | 'DELETE';

// Phase 4 Accounting Core Types
export type AccountRootType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
export type BalanceType = 'DEBIT' | 'CREDIT';
export type JournalStatus = 'DRAFT' | 'POSTED' | 'REVERSED';

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'error';
  timestamp: string;
  uptimeSeconds: number;
  environment: string;
  version: string;
}

export interface DatabaseReadiness {
  status: 'connected' | 'disconnected' | 'unconfigured';
  database: 'PostgreSQL';
  latencyMs?: number;
  error?: string;
  category?:
    | 'authentication'
    | 'database_not_found'
    | 'network'
    | 'timeout'
    | 'ssl'
    | 'configuration'
    | 'query_failure'
    | 'unknown';
  code?: string;
  ssl?: boolean;
}

export interface ReadinessResponse {
  status: 'ready' | 'not_ready';
  timestamp: string;
  checks: {
    postgres: DatabaseReadiness;
    migrations?: {
      status: 'applied' | 'pending' | 'unknown';
    };
    restoreReconciliation?: {
      status: 'ready' | 'pending' | 'db_unavailable' | 'blocked';
      unresolvedJournalCount: number;
      corruptJournalCount: number;
      details?: string;
    };
    uploadStaging?: {
      status: 'ready' | 'pending' | 'retrying' | 'blocked';
      lastErrorCode?: string | null;
      attemptCount?: number;
      details?: string;
    };
  };
  details?: string;
}

export interface SetupStatusResponse {
  isSetupRequired: boolean;
  hasCompany: boolean;
  hasSuperAdmin: boolean;
  databaseConnected: boolean;
  companyInfo?: {
    name: string;
    code: string;
    currency: string;
    timezone: string;
    logoUrl?: string | null;
  };
}

export interface InitialSetupRequest {
  company: {
    name: string;
    code: string;
    legalName?: string;
    taxId?: string;
    currency: string;
    timezone: string;
    logoUrl?: string;
    address?: string;
    phone?: string;
    email?: string;
    website?: string;
    appHeaderTitle?: string;
    brandingAssetIds?: {
      logoAssetId?: string | null;
      sealAssetId?: string | null;
      signatureAssetId?: string | null;
    };
  };
  superAdmin: {
    email: string;
    fullName: string;
    password: string;
    confirmPassword: string;
  };
}

export interface InitialSetupResult {
  success: boolean;
  message: string;
  company: {
    id: string;
    name: string;
    code: string;
    currency: string;
  };
  superAdmin: {
    id: string;
    email: string;
    fullName: string;
    role: Role;
  };
}

export type EffectivePermissionsMap = Partial<
  Record<AppModule, Partial<Record<AppAction, boolean>>>
>;

export interface UserBranchContext {
  readonly allowedBranchIds: readonly string[];
  readonly defaultBranchId: string | null;
  readonly isCompanyWide: boolean;
}

export interface AuthUser {
  id: string;
  userId: string;
  companyId: string;
  email: string;
  fullName: string;
  role: Role;
  isActive: boolean;
  lastLoginAt?: string | null;
  tokenVersion: number;
  isPreview?: boolean;
  effectivePermissions?: EffectivePermissionsMap;
  /** Server-derived active branch IDs assigned to this user (never client-supplied) */
  allowedBranchIds?: readonly string[];
  /** Server-derived deterministic default branch ID (primary branch or first active branch) */
  defaultBranchId?: string | null;
  /** True only for company-wide administrative roles (never true for BRANCH_ADMIN or EMPLOYEE) */
  isCompanyWide?: boolean;
}

export interface CompanyBankDetails {
  accountHolderName: string;
  bankName: string;
  branchName?: string | null;
  branch?: string | null;
  accountNumber: string;
  ifscCode?: string | null;
  upiId?: string | null;
  swiftBicCode?: string | null;
  paymentInstructions?: string | null;
}

export interface CompanyBankDetailsConfig {
  accountHolderName: string;
  bankName: string;
  accountNumber?: string;
  accountNumberMasked: string;
  hasAccountNumber: boolean;
  ifscCode: string;
  branchName: string;
  upiId?: string | null;
  upiIdMasked?: string | null;
  hasUpiId: boolean;
  updatedAt?: string | null;
  source?: 'COMPANY_BANK_DETAILS_V1' | 'SNAPSHOT' | 'LEGACY_BANK_ACCOUNT';
}

export interface UpsertCompanyBankDetailsRequest {
  accountHolderName: string;
  bankName: string;
  accountNumber?: string;
  ifscCode: string;
  branchName: string;
  upiId?: string | null;
}

export interface CompanyBankDetailsResponse {
  bankDetails: CompanyBankDetailsConfig | null;
  pendingApproval?: boolean;
  pendingChangeRequest?: CompanySettingsChangeRequestItem | null;
}

export interface CompanyBankDetailsMutationResponse {
  bankDetails: CompanyBankDetailsConfig | null;
  pendingApproval: boolean;
  changeRequest?: CompanySettingsChangeRequestItem;
}

export interface DocumentBankDetailsSnapshot {
  accountHolderName: string;
  bankName: string;
  accountNumber?: string | null;
  accountNumberEnc?: string | null;
  accountNumberMasked?: string | null;
  hasAccountNumber?: boolean;
  ifscCode: string;
  branchName: string;
  upiId?: string | null;
  upiIdEnc?: string | null;
  upiIdMasked?: string | null;
  hasUpiId?: boolean;
}

export type LogoSize = 'sm' | 'md' | 'lg';
export type LogoAlignment = 'left' | 'center' | 'right';

export interface DocumentBrandingSettings {
  logoSize: LogoSize;
  logoAlignment: LogoAlignment;
  signatureUrl?: string | null;
  signatureTitle?: string | null;
  signatoryName?: string | null;
  sealUrl?: string | null;
  paymentQrUrl?: string | null;
}

export interface DocumentBrandingSnapshot {
  capturedAt: string;
  companyName: string;
  legalName?: string | null;
  taxId?: string | null;
  taxRegistrationNumber?: string | null;
  address?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  logoUrl?: string | null;
  sealUrl?: string | null;
  signatureUrl?: string | null;
  paymentQrUrl?: string | null;
  logoAssetId?: string | null;
  sealAssetId?: string | null;
  signatureAssetId?: string | null;
  paymentQrAssetId?: string | null;
  signatoryName?: string | null;
  signatoryTitle?: string | null;
  bankDetails?: DocumentBankDetailsSnapshot | null;
  layout?: import('./print-settings.js').DocumentPrintLayoutConfig;
}

export interface BrandingAssetMutationResponse {
  asset: CompanyBrandingAssetItem | null;
  assets: CompanyBrandingAssetsState;
  profile?: CompanyProfile;
  pendingApproval: boolean;
  changeRequest?: CompanySettingsChangeRequestItem;
}

export interface BrandingAssetUploadResponse {
  assetUrl: string;
  assetType: 'logo' | 'signature' | 'seal' | 'payment_qr';
  fileName: string;
  sizeBytes: number;
  mimeType: string;
}

export interface CompanyProfile {
  id: string;
  code: string;
  name: string;
  legalName?: string | null;
  taxId?: string | null;
  taxRegistrationNumber?: string | null;
  currency: string;
  timezone: string;
  logoUrl?: string | null;
  address?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  appHeaderTitle?: string | null;
  bankDetails?: CompanyBankDetails | null;
  documentBranding?: DocumentBrandingSettings | null;
  brandingAssets?: CompanyBrandingAssetsState | null;
  signatureUrl?: string | null;
  sealUrl?: string | null;
  paymentQrUrl?: string | null;
  salesInvoiceEnabled?: boolean;
  roundingPrecision?: number;
  defaultDocumentLanguage?: string;
  printSettings?: DocumentPrintSettings;
  permittedMonthlyLeaveAllowances?: number[];
  pendingApproval?: boolean;
  changeRequest?: CompanySettingsChangeRequestItem;
}

export type SettingsChangeRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface CompanySettingsChangeRequestItem {
  id: string;
  companyId: string;
  requestedById: string;
  requestedByName?: string | null;
  requestedByEmail?: string | null;
  payload: Record<string, unknown>;
  status: SettingsChangeRequestStatus;
  rejectionReason?: string | null;
  reviewedById?: string | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  appliedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentPrintSettingsUpdateResponse {
  printSettings: DocumentPrintSettings;
  pendingApproval: boolean;
  changeRequest?: CompanySettingsChangeRequestItem;
}

export interface EmployeeLedgerGroupOption {
  id: string;
  code: string;
  name: string;
  rootType: AccountRootType;
  isSystem?: boolean;
}

export interface DefaultEmployeeLedgerGroupConfigResponse {
  configuredGroupId: string | null;
  configuredGroup: EmployeeLedgerGroupOption | null;
  effectiveGroup: EmployeeLedgerGroupOption | null;
  effectiveSource: 'EXPLICIT_SETTING' | 'DEFAULT_FALLBACK' | 'NONE';
  configurationError?: string | null;
  eligibleGroups: EmployeeLedgerGroupOption[];
  pendingApproval: boolean;
  pendingChangeRequest?: CompanySettingsChangeRequestItem | null;
}

export interface UpdateDefaultEmployeeLedgerGroupRequest {
  groupId: string | null;
  reason?: string | null;
}

export interface DefaultEmployeeLedgerGroupMutationResponse
  extends DefaultEmployeeLedgerGroupConfigResponse {
  changeRequest?: CompanySettingsChangeRequestItem;
}

export interface LoginRequest {
  email: string;
  password: string;
  companyCode?: string;
}

export interface LoginResponse {
  user: AuthUser;
  company: CompanyProfile;
}

export interface PreviewLoginRequest {
  id: string;
  password: string;
}

export interface PreviewLoginResponse {
  isPreviewSession: true;
  user: AuthUser;
  company: CompanyProfile;
  message: string;
}

export interface UserListItem {
  id: string;
  companyId: string;
  email: string;
  fullName: string;
  role: Role;
  isActive: boolean;
  lastLoginAt?: string | null;
  createdAt: string;
  employee?: {
    id: string;
    employeeCode: string;
    fullName?: string;
    status?: EmployeeStatus;
  } | null;
  isPreviewUser?: boolean;
  isDemoOnly?: boolean;
}

export interface CreateUserRequest {
  email: string;
  fullName: string;
  password: string;
  role: Role;
  isActive?: boolean;
  employeeId?: string;
}

export interface UpdateUserRoleRequest {
  role: Role;
}

export interface UpdateUserStatusRequest {
  isActive: boolean;
}

export interface ResetUserPasswordRequest {
  newPassword: string;
}

export interface UpdateCompanyProfileRequest {
  name: string;
  legalName?: string | null;
  taxId?: string | null;
  taxRegistrationNumber?: string | null;
  timezone: string;
  currency: string;
  logoUrl?: string | null;
  address?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  appHeaderTitle?: string | null;
  salesInvoiceEnabled?: boolean;
  defaultDocumentLanguage?: string;
  permittedMonthlyLeaveAllowances?: number[];
}

export interface RolePermissionRule {
  id?: string;
  companyId: string;
  role: Role;
  module: AppModule;
  action: AppAction;
  isGranted: boolean;
}

export interface CurrencyConfigData {
  id: string;
  companyId: string;
  currencyCode: string;
  exchangeRate: string;
  roundingPrecision: number;
  isBaseCurrency: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FiscalPeriodData {
  id: string;
  companyId: string;
  periodName: string;
  fiscalYear: number;
  periodNumber: number;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  status: FiscalPeriodStatus;
  isLocked: boolean;
  closedAt?: string | null;
  closedByUserId?: string | null;
}

export interface AuditLogData {
  id: string;
  companyId?: string | null;
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  severity: AuditSeverity;
  correlationId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  details?: string | null;
  createdAt: string;
  user?: {
    id: string;
    email: string;
    fullName: string;
    role: Role;
  } | null;
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
    timestamp: string;
  };
}

// ==========================================
// Phase 4 Accounting Specific Types
// ==========================================

export interface AccountGroupItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  rootType: AccountRootType;
  parentGroupId?: string | null;
  parentGroupName?: string | null;
  isSystem: boolean;
  createdAt: string;
}

export interface CreateAccountGroupRequest {
  code: string;
  name: string;
  rootType: AccountRootType;
  parentGroupId?: string | null;
}

export type PaymentLedgerClassification =
  | 'EMPLOYEE_PAYABLE'
  | 'EMPLOYEE_ADVANCE'
  | 'SUPPLIER_PAYABLE'
  | 'VENDOR_ADVANCE'
  | 'PURCHASE_PAYABLE'
  | 'PURCHASE_DIRECT'
  | 'OPERATING_EXPENSE'
  | 'OTHER_PAYABLE'
  | 'OTHER_PAYMENT_ELIGIBLE'
  | 'EMPLOYEE_RECOVERABLE';

export type FinalSettlementStatus =
  | 'DRAFT'
  | 'CALCULATED'
  | 'ACCOUNTS_APPROVED'
  | 'POSTED'
  | 'SETTLED'
  | 'REVERSED'
  | 'CANCELLED';

export type FinalSettlementOutcome = 'PAYABLE' | 'ZERO' | 'RECOVERABLE';

export type FinalSettlementLineType =
  | 'PRORATED_SALARY'
  | 'EARNING_ALLOWANCE'
  | 'OVERTIME'
  | 'EXPENSE_REIMBURSEMENT'
  | 'LEAVE_ENCASHMENT'
  | 'NOTICE_PAY'
  | 'GRATUITY'
  | 'UNPAID_LEAVE_DEDUCTION'
  | 'ABSENCE_DEDUCTION'
  | 'ADVANCE_RECOVERY'
  | 'NOTICE_RECOVERY'
  | 'OTHER_EARNING'
  | 'OTHER_DEDUCTION';

export type FinalSettlementWriteOffStatus =
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'REVERSED'
  | 'CANCELLED';

export type EmployeeAdvanceAllocationStatus =
  | 'DRAFT'
  | 'APPROVED'
  | 'PARTIALLY_RECOVERED'
  | 'RECOVERED'
  | 'RELEASED'
  | 'VOIDED';

export interface EmployeeAdvanceAllocationCapacitySummary {
  voucherAmount: string | null;
  voucherActiveAllocated: string | null;
  voucherAvailableToAllocate: string | null;
  lineAmount?: string | null;
  lineActiveAllocated?: string | null;
  lineAvailableToAllocate?: string | null;
}

export interface EmployeeAdvanceAllocationAuditEntry {
  id: string;
  action: string;
  severity: AuditSeverity;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  userRole: Role | null;
  details: string | null;
  correlationId: string | null;
  createdAt: string;
}

export interface EmployeeAdvanceAllocationLinkedRecovery {
  id: string;
  finalSettlementId: string;
  settlementNumber: string;
  settlementStatus: FinalSettlementStatus;
  isActive: boolean;
  recoveryAmount: string | null;
  notes: string | null;
  createdAt: string;
}

export interface EmployeeAdvanceAllocationItem {
  id: string;
  companyId: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  employeeStatus: EmployeeStatus;
  employeeBranchId: string | null;
  employeePreviousEmployeeId: string | null;
  paymentVoucherId: string;
  voucherNumber: string;
  voucherDate: string;
  voucherStatus: PaymentVoucherStatus;
  voucherCategory: PaymentVoucherCategory;
  voucherBranchId: string | null;
  paymentVoucherLineId: string | null;
  paymentVoucherLineNumber: number | null;
  advanceLedgerId: string;
  advanceLedgerCode: string | null;
  advanceLedgerName: string;
  advanceLedgerEmployeeId: string | null;
  isPooledAdvanceLedger: boolean;
  currency: string;
  allocatedAmount: string | null;
  recoveredAmount: string | null;
  remainingAmount: string | null;
  financialRedacted?: boolean;
  status: EmployeeAdvanceAllocationStatus;
  notes: string | null;
  createdByUserId: string;
  createdByUserName: string | null;
  approvedByUserId: string | null;
  approvedByUserName: string | null;
  approvedAt: string | null;
  releasedByUserId: string | null;
  releasedByUserName: string | null;
  releasedAt: string | null;
  releaseReason: string | null;
  voidedByUserId: string | null;
  voidedByUserName: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  activeRecoveryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface EmployeeAdvanceAllocationDetail extends EmployeeAdvanceAllocationItem {
  capacity: EmployeeAdvanceAllocationCapacitySummary;
  linkedRecoveries: EmployeeAdvanceAllocationLinkedRecovery[];
  history: EmployeeAdvanceAllocationAuditEntry[];
}

export interface EligibleAdvanceVoucherLineOption {
  id: string;
  lineNumber: number;
  ledgerId: string;
  ledgerCode: string | null;
  ledgerName: string;
  ledgerEmployeeId: string | null;
  ledgerIsActive?: boolean;
  ledgerCurrency?: string | null;
  isPooledAdvanceLedger: boolean;
  amount: string;
  activeAllocated: string;
  availableAmount: string;
  description: string | null;
}

export interface EligibleAdvanceVoucherOption {
  id: string;
  voucherNumber: string;
  voucherDate: string;
  payeeName: string | null;
  narration: string;
  currency: string;
  amount: string;
  activeAllocated: string;
  availableAmount: string;
  headerAdvanceLedgerId: string | null;
  headerAdvanceLedgerCode: string | null;
  headerAdvanceLedgerName: string | null;
  headerAdvanceLedgerEmployeeId: string | null;
  headerAdvanceLedgerIsActive?: boolean;
  headerAdvanceLedgerCurrency?: string | null;
  isHeaderPooled: boolean;
  hasLines: boolean;
  lines: EligibleAdvanceVoucherLineOption[];
}

export interface AdvanceAllocationEmployeeOption {
  id: string;
  employeeCode: string;
  fullName: string;
  status: EmployeeStatus;
  branchId: string | null;
  previousEmployeeId: string | null;
}

export interface AdvanceAllocationEmployeeLookupResponse {
  items: AdvanceAllocationEmployeeOption[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface CreateEmployeeAdvanceAllocationRequest {
  employeeId: string;
  paymentVoucherId: string;
  paymentVoucherLineId?: string | null;
  advanceLedgerId?: string | null;
  allocatedAmount: string;
  notes?: string | null;
}

export interface ReleaseEmployeeAdvanceAllocationRequest {
  reason: string;
}

export interface VoidEmployeeAdvanceAllocationRequest {
  reason: string;
}

export interface FinalSettlementLineItem {
  id: string;
  lineNumber: number;
  lineType: FinalSettlementLineType;
  description: string;
  ledgerId: string | null;
  ledgerCode?: string | null;
  ledgerName?: string | null;
  isDeduction: boolean;
  amount: string | null;
  sourceEntityType: string | null;
  sourceEntityId: string | null;
}

export interface FinalSettlementAuditEntry {
  id: string;
  action: string;
  severity: AuditSeverity;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  userRole: Role | null;
  details: string | null;
  correlationId: string | null;
  createdAt: string;
}

export interface FinalSettlementItem {
  id: string;
  companyId: string;
  settlementNumber: string;
  employeeId: string;
  employeeCode: string | null;
  employeeName: string | null;
  employeeStatus: EmployeeStatus | null;
  employeePreviousEmployeeId: string | null;
  branchId: string | null;
  branchCode: string | null;
  branchName: string | null;
  ledgerId: string | null;
  ledgerCode: string | null;
  ledgerName: string | null;
  resignationDate: string | null;
  lastWorkingDate: string;
  periodStartDate: string;
  periodEndDate: string;
  currency: string;
  status: FinalSettlementStatus;
  outcome: FinalSettlementOutcome | null;
  grossEarnings: string | null;
  totalDeductions: string | null;
  advanceRecoveryTotal: string | null;
  priorLedgerBalanceSnapshot: string | null;
  newEarningsTotal: string | null;
  newDeductionsTotal: string | null;
  netSettlementAmount: string | null;
  netPayableAmount: string | null;
  recoverableInitialAmount: string | null;
  recoverableCollectedAmount: string | null;
  recoverableWrittenOffAmount: string | null;
  recoverableRemainingAmount: string | null;
  financialRedacted?: boolean;
  postingDate?: string | null;
  fiscalPeriodId?: string | null;
  recoverableLedgerId?: string | null;
  journalEntryId: string | null;
  reversalJournalEntryId: string | null;
  payoutPaymentVoucherId: string | null;
  createdByUserId: string;
  createdByUserName: string | null;
  calculatedAt: string | null;
  accountsApprovedByUserId: string | null;
  accountsApprovedByUserName: string | null;
  accountsApprovedAt: string | null;
  postedByUserId: string | null;
  postedByUserName: string | null;
  postedAt: string | null;
  settledAt: string | null;
  reversedByUserId: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
  cancelledByUserId: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FinalSettlementDetail extends FinalSettlementItem {
  calculationSnapshot: Record<string, unknown> | null;
  lines: FinalSettlementLineItem[];
  history: FinalSettlementAuditEntry[];
}

export interface CreateFinalSettlementRequest {
  employeeId: string;
  idempotencyKey?: string | null;
  notes?: string | null;
}

export interface CalculateFinalSettlementRequest {
  selectedAdvanceRecoveries?: Array<{
    paymentVoucherId: string;
    advanceAllocationId?: string | null;
    recoveryAmount: string;
    notes?: string | null;
  }>;
  notes?: string | null;
}

export interface ApproveFinalSettlementAccountsRequest {
  notes?: string | null;
}

export interface CancelFinalSettlementRequest {
  reason: string;
}

export interface PostFinalSettlementRequest {
  postingDate: string; // YYYY-MM-DD
  payrollExpenseLedgerId?: string | null;
  deductionsLedgerId?: string | null;
  recoverableLedgerId?: string | null;
  fiscalPeriodId?: string | null;
  notes?: string | null;
}

export interface ReverseFinalSettlementRequest {
  reason: string;
}

export interface CreateFinalSettlementPayoutRequest {
  voucherDate: string; // YYYY-MM-DD
  employeeId?: string | null;
  paidToLedgerId?: string | null;
  bankAccountId?: string | null;
  paymentFromLedgerId?: string | null;
  amount: string | number;
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  payeeName?: string | null;
  narration: string;
  idempotencyKey?: string | null;
}

export interface FinalSettlementPayoutsResponse {
  settlementId: string;
  settlementNumber: string;
  employeeId: string;
  status: FinalSettlementStatus;
  outcome: FinalSettlementOutcome;
  currency: string;
  postingDate: string | null;
  employeePayableLedgerId: string | null;
  netPayableAmount: string | null;
  settledPaidAmount: string | null;
  reservedPayoutAmount: string | null;
  remainingPayableAmount: string | null;
  payouts: PaymentVoucherItem[];
  financialRedacted?: boolean;
}

export interface AccountLedgerItem {
  id: string;
  companyId: string;
  groupId: string;
  groupName?: string;
  rootType?: AccountRootType;
  code?: string | null;
  name: string;
  description?: string | null;
  currency: string;
  isActive: boolean;
  openingBalance: string;
  openingBalanceType: BalanceType;
  employeeId?: string | null;
  paymentClassification?: PaymentLedgerClassification | null;
  currentBalance?: string;
  currentBalanceType?: BalanceType;
  openingBalanceLocked?: boolean;
  openingBalanceLockReason?: string | null;
  createdAt: string;
}

export interface CreateAccountLedgerRequest {
  groupId: string;
  code?: string | null;
  codeSource?: 'AUTO' | 'MANUAL';
  name: string;
  description?: string | null;
  currency?: string;
  openingBalance?: string;
  openingBalanceType?: BalanceType;
  employeeId?: string | null;
  paymentClassification?: PaymentLedgerClassification | null;
}

export interface SuggestedLedgerCodeResponse {
  groupId: string;
  groupCode: string;
  groupName: string;
  suggestedCode: string;
  allowedRangeLabel: string;
}

export interface UpdateAccountLedgerRequest {
  groupId?: string;
  code?: string | null;
  name?: string;
  description?: string | null;
  currency?: string;
  openingBalance?: string;
  openingBalanceType?: BalanceType;
  paymentClassification?: PaymentLedgerClassification | null;
}

export interface JournalLineItem {
  id?: string;
  ledgerId: string;
  ledgerCode?: string | null;
  ledgerName?: string;
  lineNumber: number;
  debit: string;
  credit: string;
  description?: string | null;
}

export type JournalSourceModule =
  | 'MANUAL'
  | 'CONTRA'
  | 'INVOICE'
  | 'RECEIPT'
  | 'PAYMENT_VOUCHER'
  | 'EXPENSE_CLAIM'
  | 'PAYROLL'
  | 'FINAL_SETTLEMENT';

export interface JournalEntryItem {
  id: string;
  companyId: string;
  voucherNumber: string;
  idempotencyKey?: string | null;
  entryDate: string; // YYYY-MM-DD
  fiscalPeriodId?: string | null;
  narration: string;
  reference?: string | null;
  status: JournalStatus;
  totalDebit: string;
  totalCredit: string;
  postedAt?: string | null;
  postedByUserName?: string | null;
  reversedAt?: string | null;
  reversedByUserName?: string | null;
  reversalOfId?: string | null;
  reversalOfVoucherNumber?: string | null;
  reversedByVoucherNumber?: string | null;
  sourceModule?: JournalSourceModule;
  isReversibleDirectly?: boolean;
  createdByUserName?: string;
  createdAt: string;
  lines: JournalLineItem[];
}

export interface CreateJournalEntryRequest {
  entryDate: string; // YYYY-MM-DD
  fiscalPeriodId?: string | null;
  narration: string;
  reference?: string | null;
  idempotencyKey?: string | null;
  lines: Array<{
    ledgerId: string;
    debit: string;
    credit: string;
    description?: string | null;
  }>;
  autoPost?: boolean;
  dateOverrideReason?: string | null;
}

export interface UpdateJournalEntryRequest {
  entryDate: string; // YYYY-MM-DD
  fiscalPeriodId?: string | null;
  narration: string;
  reference?: string | null;
  lines: Array<{
    ledgerId: string;
    debit: string;
    credit: string;
    description?: string | null;
  }>;
  dateOverrideReason?: string | null;
}

export interface DeleteVoucherDraftResult {
  deleted: true;
  id: string;
  voucherNumber: string;
}

// ==========================================
// Phase 4.1 Contra Entry Specific Types
// ==========================================

export type ContraTransferType =
  | 'CASH_TO_BANK'
  | 'BANK_TO_CASH'
  | 'BANK_TO_BANK'
  | 'CASH_TO_CASH'
  | 'INTERNAL_TRANSFER';

export interface ContraLineInput {
  ledgerId: string;
  debit: string;
  credit: string;
  description?: string | null;
}

export interface ContraEntryItem {
  id: string;
  companyId: string;
  voucherNumber: string; // CV-YYYY-XXXX
  idempotencyKey?: string | null;
  entryDate: string; // YYYY-MM-DD
  fiscalPeriodId?: string | null;
  contraType: ContraTransferType;
  sourceLedgerId: string;
  sourceLedgerName: string;
  sourceLedgerCode?: string | null;
  destinationLedgerId: string;
  destinationLedgerName: string;
  destinationLedgerCode?: string | null;
  sourceLineCount?: number;
  destinationLineCount?: number;
  amount: string; // formatted Decimal(18, 4)
  totalDebit?: string;
  totalCredit?: string;
  reference?: string | null;
  narration: string;
  status: JournalStatus; // DRAFT | POSTED | REVERSED
  postedAt?: string | null;
  postedByUserName?: string | null;
  reversedAt?: string | null;
  reversedByUserName?: string | null;
  reversalOfId?: string | null;
  reversalOfVoucherNumber?: string | null;
  reversedByVoucherNumber?: string | null;
  createdByUserName?: string | null;
  createdAt: string;
  lines: JournalLineItem[];
}

export interface CreateContraEntryRequest {
  entryDate: string; // YYYY-MM-DD
  /** Legacy 2-line fields (optional when `lines` is supplied) */
  sourceLedgerId?: string;
  destinationLedgerId?: string;
  amount?: string;
  sourceDescription?: string | null;
  destinationDescription?: string | null;
  /** Multi-line Contra allocations (preferred for multi-account Cash/Bank transfers) */
  lines?: ContraLineInput[];
  contraType?: ContraTransferType;
  reference?: string | null;
  narration?: string | null;
  fiscalPeriodId?: string | null;
  autoPost?: boolean;
  idempotencyKey?: string | null;
  dateOverrideReason?: string | null;
}

export interface UpdateContraEntryRequest {
  entryDate: string; // YYYY-MM-DD
  sourceLedgerId?: string;
  destinationLedgerId?: string;
  amount?: string;
  sourceDescription?: string | null;
  destinationDescription?: string | null;
  lines?: ContraLineInput[];
  contraType?: ContraTransferType;
  reference?: string | null;
  narration?: string | null;
  fiscalPeriodId?: string | null;
  dateOverrideReason?: string | null;
}

export type ContraLedgerCategory = 'CASH' | 'BANK';

export interface ContraEligibleLedgerItem {
  id: string;
  code: string | null;
  name: string;
  groupId: string;
  groupName: string;
  rootType: AccountRootType;
  category: ContraLedgerCategory;
  bankAccountId?: string | null;
  bankName?: string | null;
  accountHolderName?: string | null;
  accountType?: string | null;
  isDefaultCash?: boolean;
}

export interface ContraEligibleLedgersResponse {
  ledgers: ContraEligibleLedgerItem[];
  cashLedgers: ContraEligibleLedgerItem[];
  bankLedgers: ContraEligibleLedgerItem[];
  defaultCashLedgerId?: string | null;
}

export type ReceiptLineType = 'CUSTOMER_RECEIVABLE' | 'DIRECT_REVENUE' | 'OTHER_LEDGER';

export interface ReceiptCreditEligibleLedgerItem {
  id: string;
  code: string | null;
  name: string;
  groupId: string;
  groupName: string;
  rootType: AccountRootType;
  allowedLineTypes: ReceiptLineType[];
  isCustomerReceivable?: boolean;
}

export interface ReceiptEligibleLedgersResponse extends ContraEligibleLedgersResponse {
  creditLedgers?: ReceiptCreditEligibleLedgerItem[];
}

export interface TrialBalanceRow {
  ledgerId: string;
  code: string;
  name: string;
  rootType: AccountRootType;
  groupName: string;
  currency?: string;
  openingDebit: string;
  openingCredit: string;
  periodDebit: string;
  periodCredit: string;
  closingDebit: string;
  closingCredit: string;
}

export interface TrialBalanceReport {
  companyId: string;
  currency?: string;
  fromDate: string;
  toDate: string;
  rows: TrialBalanceRow[];
  totalOpeningDebit: string;
  totalOpeningCredit: string;
  totalPeriodDebit: string;
  totalPeriodCredit: string;
  totalClosingDebit: string;
  totalClosingCredit: string;
  isOpeningBalanced?: boolean;
  isPeriodBalanced?: boolean;
  isClosingBalanced?: boolean;
  openingImbalanceAmount?: string;
  periodImbalanceAmount?: string;
  closingImbalanceAmount?: string;
  isBalanced: boolean;
  reconciliationStatus: 'BALANCED' | 'DISCREPANCY';
  imbalanceAmount: string;
}

export interface LedgerStatementLine {
  lineId?: string;
  journalId: string;
  voucherNumber: string;
  entryDate: string;
  narration: string;
  reference?: string | null;
  debit: string;
  credit: string;
  runningBalance: string;
  runningBalanceType: BalanceType;
}

export interface LedgerStatementPagination {
  page: number;
  limit: number;
  totalLines: number;
  totalPages: number;
}

export interface LedgerStatementReport {
  ledger: AccountLedgerItem;
  fromDate: string;
  toDate: string;
  openingBalance: string;
  openingBalanceType: BalanceType;
  lines: LedgerStatementLine[];
  totalDebit: string;
  totalCredit: string;
  closingBalance: string;
  closingBalanceType: BalanceType;
  pagination?: LedgerStatementPagination;
}

export interface ProfitAndLossReport {
  companyId: string;
  currency?: string;
  fromDate: string;
  toDate: string;
  incomeGroups: Array<{
    groupName: string;
    ledgers: Array<{ name: string; code?: string | null; amount: string }>;
    subtotal: string;
  }>;
  totalIncome: string;
  expenseGroups: Array<{
    groupName: string;
    ledgers: Array<{ name: string; code?: string | null; amount: string }>;
    subtotal: string;
  }>;
  totalExpense: string;
  netProfit: string;
  isProfitable: boolean;
}

export interface BalanceSheetReport {
  companyId: string;
  currency?: string;
  asOfDate: string;
  assetGroups: Array<{
    groupName: string;
    ledgers: Array<{ name: string; code?: string | null; amount: string }>;
    subtotal: string;
  }>;
  totalAssets: string;
  liabilityGroups: Array<{
    groupName: string;
    ledgers: Array<{ name: string; code?: string | null; amount: string }>;
    subtotal: string;
  }>;
  totalLiabilities: string;
  equityGroups: Array<{
    groupName: string;
    ledgers: Array<{ name: string; code?: string | null; amount: string }>;
    subtotal: string;
  }>;
  currentPeriodProfit: string;
  totalEquity: string;
  totalLiabilitiesAndEquity: string;
  isBalanced: boolean;
  discrepancy: string;
}

export interface OpeningBalanceValidationResult {
  isBalanced: boolean;
  totalOpeningDebit: string;
  totalOpeningCredit: string;
  discrepancy: string;
  unbalancedLedgersCount: number;
  nonZeroOpeningLedgersCount?: number;
}

// ==========================================
// Phase 4.2 Cash Book & Bank Book Types
// ==========================================

export type CashBankBookType = 'CASH' | 'BANK';

export interface CashBankBookLine {
  id?: string;
  lineId?: string;
  journalId: string;
  voucherNumber: string;
  entryDate: string; // YYYY-MM-DD
  reference?: string | null;
  narration: string;
  counterpartyAccount: string;
  counterpartyLedgerId?: string | null;
  debit: string; // Receipts (Cash Book) or Deposits (Bank Book)
  credit: string; // Payments (Cash Book) or Withdrawals (Bank Book)
  runningBalance: string;
  runningBalanceType: BalanceType;
}

export interface CashBankBookEligibleLedger {
  id: string;
  name: string;
  code: string | null;
  currency: string;
  category: 'CASH' | 'BANK';
  currentBalance?: string;
  currentBalanceType?: BalanceType;
}

export interface CashBankBookReport {
  companyId: string;
  bookType: CashBankBookType;
  ledger: AccountLedgerItem | null;
  eligibleLedgers: CashBankBookEligibleLedger[];
  fromDate: string;
  toDate: string;
  openingBalance: string;
  openingBalanceType: BalanceType;
  lines: CashBankBookLine[];
  totalDebit: string; // Total Receipts / Total Deposits
  totalCredit: string; // Total Payments / Total Withdrawals
  closingBalance: string;
  closingBalanceType: BalanceType;
}

// ==========================================
// Phase 5: Billing, Quotations & Receipts Types
// ==========================================

export type QuotationStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
export type InvoiceStatus = 'DRAFT' | 'ISSUED' | 'PARTIALLY_PAID' | 'PAID' | 'VOID';
export type PaymentMethod = 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' | 'CREDIT_CARD' | 'OTHER';
export type ReceiptStatus = 'POSTED' | 'VOID';

export type CustomerType = 'INDIVIDUAL' | 'BUSINESS';

export interface CustomerDuplicateMatch {
  id: string;
  code: string;
  name: string;
  email: string | null;
  phone: string | null;
  taxId: string | null;
  matchedOn: Array<'name' | 'email' | 'phone' | 'taxId'>;
}

export interface CustomerItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  customerType?: CustomerType;
  contactPerson?: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  shippingAddress?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  postalCode?: string | null;
  taxId: string | null;
  notes?: string | null;
  currency: string;
  paymentTermsDays: number;
  receivableLedgerId: string | null;
  receivableLedgerName?: string | null;
  isActive: boolean;
  createdAt: string;
  totalInvoiced?: string;
  totalPaid?: string;
  balanceDue?: string;
}

export interface CreateCustomerRequest {
  code?: string;
  name: string;
  customerType?: CustomerType;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  shippingAddress?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  postalCode?: string | null;
  taxId?: string | null;
  notes?: string | null;
  currency?: string;
  paymentTermsDays?: number;
  receivableLedgerId?: string | null;
}

export interface UpdateCustomerRequest {
  code?: string;
  name?: string;
  customerType?: CustomerType;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  shippingAddress?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  postalCode?: string | null;
  taxId?: string | null;
  notes?: string | null;
  paymentTermsDays?: number;
  receivableLedgerId?: string | null;
  isActive?: boolean;
}

export interface DeleteCustomerDependencyCounts {
  invoices: number;
  receipts: number;
  receiptAllocations: number;
  quotations: number;
  journalEntries: number;
  ledgerReferences: number;
  sharedArManualJournals?: number;
}

export interface DeleteCustomerResponse {
  success: boolean;
  deletedCustomerId: string;
  code: string;
  name: string;
  message: string;
}

export interface QuotationLineItem {
  id?: string;
  lineNumber: number;
  itemDescription: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  taxRate: string;
  taxAmount: string;
  lineTotal: string;
}

export interface QuotationItem {
  id: string;
  companyId: string;
  quotationNumber: string;
  customerId: string | null;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  customerAddress: string | null;
  customerTaxId?: string | null;
  quotationDate: string; // YYYY-MM-DD
  validUntilDate: string; // YYYY-MM-DD
  status: QuotationStatus;
  currency: string;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  total: string;
  notes: string | null;
  terms: string | null;
  documentTitle: string | null;
  convertedToInvoiceId: string | null;
  createdByUserName?: string | null;
  createdAt: string;
  brandingSnapshot?: DocumentBrandingSnapshot | null;
  lines: QuotationLineItem[];
}

export interface CreateQuotationRequest {
  customerId?: string | null;
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  quotationDate: string; // YYYY-MM-DD
  validUntilDate: string; // YYYY-MM-DD
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  currency?: string;
  idempotencyKey?: string | null;
  lines: Array<{
    itemDescription: string;
    quantity: string | number;
    unitPrice: string | number;
    discountAmount?: string | number;
    taxRate?: string | number;
  }>;
}

export interface UpdateQuotationRequest {
  customerId?: string | null;
  customerName?: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  quotationDate?: string;
  validUntilDate?: string;
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  lines?: Array<{
    itemDescription: string;
    quantity: string | number;
    unitPrice: string | number;
    discountAmount?: string | number;
    taxRate?: string | number;
  }>;
}

export interface SoftDeleteQuotationResponse {
  deleted: boolean;
  id: string;
  quotationNumber: string;
  deletedAt: string;
}

export interface InvoiceLineItem {
  id?: string;
  lineNumber: number;
  itemDescription: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  taxRate: string;
  taxAmount: string;
  lineTotal: string;
  revenueLedgerId?: string | null;
  revenueLedgerName?: string | null;
}

export interface InvoiceItem {
  id: string;
  companyId: string;
  invoiceNumber: string;
  quotationId: string | null;
  customerId: string | null;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  customerAddress: string | null;
  customerTaxId: string | null;
  invoiceDate: string; // YYYY-MM-DD
  dueDate: string;     // YYYY-MM-DD
  status: InvoiceStatus;
  currency: string;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  total: string;
  amountPaid: string;
  balanceDue: string;
  notes: string | null;
  terms: string | null;
  documentTitle: string | null;
  journalEntryId: string | null;
  journalVoucherNumber?: string | null;
  issuedAt: string | null;
  issuedByUserName?: string | null;
  voidedAt: string | null;
  voidedByUserName?: string | null;
  voidReason: string | null;
  createdByUserName?: string | null;
  createdAt: string;
  brandingSnapshot?: DocumentBrandingSnapshot | null;
  lines: InvoiceLineItem[];
  allocations?: Array<{
    receiptId: string;
    receiptNumber: string;
    receiptDate: string;
    allocatedAmount: string;
  }>;
}

export interface CreateInvoiceRequest {
  quotationId?: string | null;
  customerId?: string | null;
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  invoiceDate: string; // YYYY-MM-DD
  dueDate: string;     // YYYY-MM-DD
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  currency?: string;
  lines: Array<{
    itemDescription: string;
    quantity: string | number;
    unitPrice: string | number;
    discountAmount?: string | number;
    taxRate?: string | number;
    revenueLedgerId?: string | null;
  }>;
}

export interface UpdateInvoiceRequest {
  customerId?: string | null;
  customerName?: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  invoiceDate?: string;
  dueDate?: string;
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  lines?: Array<{
    itemDescription: string;
    quantity: string | number;
    unitPrice: string | number;
    discountAmount?: string | number;
    taxRate?: string | number;
    revenueLedgerId?: string | null;
  }>;
}

export interface IssueInvoiceRequest {
  receivablesLedgerId?: string;
  revenueLedgerId?: string;
  taxPayableLedgerId?: string;
  idempotencyKey?: string;
}

export interface ReceiptAllocationItem {
  id: string;
  receiptId: string;
  invoiceId: string;
  invoiceNumber: string;
  invoiceTotal: string;
  allocatedAmount: string;
}

export interface CustomerReceiptLineItem {
  id: string;
  receiptId: string;
  lineNumber: number;
  lineType: ReceiptLineType;
  ledgerId: string;
  ledgerCode?: string | null;
  ledgerName: string;
  ledgerRootType?: AccountRootType;
  amount: string;
  description: string | null;
  referenceNumber: string | null;
}

export interface CreateCustomerReceiptLineInput {
  lineType: ReceiptLineType;
  ledgerId: string;
  amount: string | number;
  description?: string | null;
  referenceNumber?: string | null;
}

export interface CustomerReceiptItem {
  id: string;
  companyId: string;
  receiptNumber: string;
  receiptDate: string; // YYYY-MM-DD
  customerId: string;
  customerName: string;
  currency?: string;
  amount: string;
  receivableAmount?: string;
  allocatedTotal: string;
  unallocatedAmount: string;
  paymentMethod: PaymentMethod;
  referenceNumber: string | null;
  receivingLedgerId: string;
  receivingLedgerName?: string | null;
  receivableLedgerId: string | null;
  receivableLedgerName?: string | null;
  journalEntryId: string | null;
  journalVoucherNumber?: string | null;
  status: ReceiptStatus;
  notes: string | null;
  voidedAt: string | null;
  voidedByUserName?: string | null;
  voidReason: string | null;
  createdByUserName?: string | null;
  createdAt: string;
  brandingSnapshot?: DocumentBrandingSnapshot | null;
  allocations: ReceiptAllocationItem[];
  lines?: CustomerReceiptLineItem[];
  lineCount?: number;
}

export interface CreateCustomerReceiptRequest {
  receiptDate: string; // YYYY-MM-DD
  customerId: string;
  amount?: string | number; // Required for legacy single-ledger; optional/verified equal when `lines` provided
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  receivingLedgerId: string; // Cash / Bank Account Ledger
  receivableLedgerId?: string; // Optional: derived or default for legacy single-ledger AR receipts
  notes?: string | null;
  idempotencyKey?: string;
  allocations?: Array<{
    invoiceId: string;
    amount: string | number;
  }>;
  lines?: CreateCustomerReceiptLineInput[];
}

// ============================================================================
// PHASE 6: EMPLOYEE MANAGEMENT, DEPARTMENTS, DESIGNATIONS & SALARY STRUCTURE
// ============================================================================

export type EmployeeStatus = 'ACTIVE' | 'INACTIVE' | 'EXITED';
export type EmploymentType = 'FULL_TIME' | 'PART_TIME' | 'CONTRACT' | 'INTERN';

export interface DepartmentItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  description: string | null;
  isActive: boolean;
  employeeCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDepartmentRequest {
  code: string;
  name: string;
  description?: string | null;
}

export interface UpdateDepartmentRequest {
  code?: string;
  name?: string;
  description?: string | null;
  isActive?: boolean;
}

export interface DesignationItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  description: string | null;
  isActive: boolean;
  employeeCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDesignationRequest {
  code: string;
  name: string;
  description?: string | null;
}

export interface UpdateDesignationRequest {
  code?: string;
  name?: string;
  description?: string | null;
  isActive?: boolean;
}

export interface SalaryRevisionItem {
  id: string;
  companyId: string;
  employeeId: string;
  fixedSalary: string;
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo: string | null; // YYYY-MM-DD
  revisionReason: string | null;
  notes: string | null;
  createdByUserId: string;
  createdByUserName?: string | null;
  createdAt: string;
}

export interface CreateSalaryRevisionRequest {
  fixedSalary: string | number;
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo?: string | null; // YYYY-MM-DD
  revisionReason?: string | null;
  notes?: string | null;
}

export type BiometricEnrollmentMappingSource = 'EXPLICIT' | 'DEVICE_SYNC';

export interface EmployeeBiometricMappingItem {
  id: string;
  companyId: string;
  employeeId: string;
  terminalId: string;
  terminalName?: string | null;
  terminalModel?: string | null;
  deviceSerialNumber?: string | null;
  terminalIsActive?: boolean;
  enrollmentId: string;
  isActive: boolean;
  source: BiometricEnrollmentMappingSource;
  createdAt: string;
  updatedAt: string;
}

export interface EmployeeBiometricMappingInput {
  terminalId: string;
  enrollmentId: string;
  isActive?: boolean;
  source?: BiometricEnrollmentMappingSource;
}

export interface DeviceEnrolledUserItem {
  uid?: number;
  enrollmentId: string;
  name?: string | null;
  cardNo?: string | null;
  terminalId: string;
  syncedAt?: string | null;
}

export interface BiometricTerminalEnrollmentOptionsResponse {
  terminals: BiometricTerminalItem[];
  deviceUsersByTerminal: Record<string, DeviceEnrolledUserItem[]>;
  activeMappings: Array<{
    id: string;
    employeeId: string;
    employeeCode: string;
    employeeName: string;
    employeeStatus: EmployeeStatus;
    terminalId: string;
    enrollmentId: string;
  }>;
}

export interface EmployeeItem {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  photoUrl: string | null;
  dateOfBirth: string | null; // YYYY-MM-DD
  dateOfJoining: string; // YYYY-MM-DD
  departmentId: string | null;
  departmentName?: string | null;
  designationId: string | null;
  designationName?: string | null;
  branchId?: string | null;
  branchCode?: string | null;
  branchName?: string | null;
  employmentType: EmploymentType;
  status: EmployeeStatus;
  notes: string | null;
  biometricDeviceId: string | null;
  biometricMappings?: EmployeeBiometricMappingItem[];
  userId: string | null;
  userEmail?: string | null;
  userActive?: boolean;
  ledgerId: string | null;
  ledgerCode?: string | null;
  ledgerName?: string | null;
  currentSalary?: string | null;
  salaryRevisionsCount?: number;
  shiftId?: string | null;
  shiftName?: string | null;
  shiftStartTime?: string | null;
  shiftEndTime?: string | null;
  shiftIsOvernight?: boolean | null;
  configuredDailyWorkingHours?: number | null;
  dailyWorkingHours?: number | null;
  monthlyLeaveAllowance?: number | null;
  effectiveWorkPolicy?: {
    dailyWorkingHours: number | null;
    monthlyLeaveAllowance: number;
    shiftId: string | null;
    effectiveFrom: string;
    effectiveTo: string | null;
    source: 'REVISION' | 'EMPLOYEE_FALLBACK';
  } | null;
  createdAt: string;
  updatedAt: string;
  resignationDate?: string | null;
  lastWorkingDate?: string | null;
  resignationReason?: string | null;
  approvedById?: string | null;
  approvedAt?: string | null;
  previousEmployeeId?: string | null;
  previousEmployeeCode?: string | null;
  previousEmployeeName?: string | null;
  rehiredToEmployeeId?: string | null;
  rehiredToEmployeeCode?: string | null;
  rehireReason?: string | null;
  rehireApprovedById?: string | null;
  rehireApprovedAt?: string | null;
}

export interface EmployeeWorkPolicyRevisionItem {
  id: string;
  companyId: string;
  employeeId: string;
  shiftId: string | null;
  shiftName?: string | null;
  shiftCode?: string | null;
  shiftStartTime?: string | null;
  shiftEndTime?: string | null;
  shiftIsOvernight?: boolean | null;
  dailyWorkingHours: number | null;
  monthlyLeaveAllowance: number | null;
  effectiveDailyWorkingHours: number | null;
  effectiveMonthlyLeaveAllowance: number;
  effectiveFrom: string; // YYYY-MM-DD
  effectiveTo: string | null; // YYYY-MM-DD
  revisionReason: string | null;
  notes: string | null;
  createdByUserId: string;
  createdByUserName?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateEmployeeWorkPolicyRevisionRequest {
  shiftId?: string | null;
  dailyWorkingHours?: number | null;
  monthlyLeaveAllowance?: number | null;
  effectiveFrom?: string; // YYYY-MM-DD (used for shiftId / dailyWorkingHours; monthlyLeaveAllowance always starts 1st of next month)
  revisionReason?: string | null;
  notes?: string | null;
}

export interface CreateEmployeeRequest {
  employeeCode: string;
  fullName: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  photoUrl?: string | null;
  dateOfBirth?: string | null;
  dateOfJoining: string;
  departmentId?: string | null;
  designationId?: string | null;
  branchId?: string | null;
  employmentType?: EmploymentType;
  status?: EmployeeStatus;
  notes?: string | null;
  biometricDeviceId?: string | null;
  biometricMappings?: EmployeeBiometricMappingInput[];
  initialSalary?: string | number;
  shiftId?: string | null;
  dailyWorkingHours?: number | null;
  monthlyLeaveAllowance?: number | null;
  policyEffectiveFrom?: string; // YYYY-MM-DD
}

export interface UpdateEmployeeRequest {
  employeeCode?: string;
  fullName?: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  photoUrl?: string | null;
  dateOfBirth?: string | null;
  dateOfJoining?: string;
  departmentId?: string | null;
  designationId?: string | null;
  branchId?: string | null;
  employmentType?: EmploymentType;
  status?: EmployeeStatus;
  notes?: string | null;
  biometricDeviceId?: string | null;
  biometricMappings?: EmployeeBiometricMappingInput[];
  shiftId?: string | null;
  dailyWorkingHours?: number | null;
  monthlyLeaveAllowance?: number | null;
  policyEffectiveFrom?: string; // YYYY-MM-DD
  policyRevisionReason?: string | null;
  policyRevisionNotes?: string | null;
}

export interface ResignEmployeeRequest {
  resignationDate: string; // YYYY-MM-DD
  lastWorkingDate: string; // YYYY-MM-DD
  resignationReason?: string | null;
}

export interface RehireEmployeeRequest {
  employeeCode: string;
  dateOfJoining: string; // YYYY-MM-DD
  fullName?: string;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  photoUrl?: string | null;
  dateOfBirth?: string | null;
  departmentId?: string | null;
  designationId?: string | null;
  branchId: string;
  employmentType?: EmploymentType;
  notes?: string | null;
  rehireReason?: string | null;
  // Required new login identity (Mandatory Rule 4)
  loginEmail: string;
  loginPassword: string;
  loginRole?: Role;
  // Optional work policy / compensation / biometric mappings for the new employment period
  initialSalary?: string | number;
  shiftId?: string | null;
  dailyWorkingHours?: number | null;
  monthlyLeaveAllowance?: number | null;
  policyEffectiveFrom?: string; // YYYY-MM-DD
  biometricMappings?: EmployeeBiometricMappingInput[];
}

export interface EmploymentHistoryPeriodItem {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  status: EmployeeStatus;
  dateOfJoining: string;
  resignationDate: string | null;
  lastWorkingDate: string | null;
  branchId: string | null;
  branchName: string | null;
  userId: string | null;
  userEmail: string | null;
  userActive: boolean;
  previousEmployeeId: string | null;
  rehireApprovedAt: string | null;
  rehireReason: string | null;
  isCurrentRecord: boolean;
}

export interface RehireEmployeeResponse {
  employee: EmployeeItem;
  previousEmployee: {
    id: string;
    employeeCode: string;
    fullName: string;
    status: EmployeeStatus;
    resignationDate: string | null;
    lastWorkingDate: string | null;
    userId: string | null;
  };
  user: {
    id: string;
    email: string;
    role: Role;
    isActive: boolean;
  };
  ledger: {
    id: string;
    code: string | null;
    name: string;
  };
}

export interface CreateEmployeeLoginRequest {
  email: string;
  password: string;
  role?: Role;
}

export interface LinkEmployeeLedgerRequest {
  ledgerId?: string; // Link existing ledger
  createLedger?: boolean; // Or automatically create ledger under Payroll/Employee group
  groupId?: string; // If creating new, optional group ID
}

export type EmployeeStatementSourceType =
  | 'SALARY_POSTING'
  | 'SALARY_SETTLEMENT'
  | 'FINAL_SETTLEMENT'
  | 'EXPENSE_CLAIM_ACCRUAL'
  | 'EXPENSE_CLAIM_PAYMENT'
  | 'PAYMENT_VOUCHER'
  | 'REVERSAL'
  | 'MANUAL_JOURNAL';

export interface EmployeeAccountStatementEmployeeInfo {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  departmentName: string | null;
  designationName: string | null;
  status: EmployeeStatus;
  dateOfJoining: string;
}

export interface EmployeeAccountStatementLedgerInfo {
  id: string;
  code: string | null;
  name: string;
  groupId: string;
  groupName: string;
  rootType: AccountRootType;
  paymentClassification: PaymentLedgerClassification | null;
  currency: string;
  isActive: boolean;
  openingBalance: string;
  openingBalanceType: BalanceType;
}

export interface EmployeeAccountStatementLine {
  lineId: string;
  journalId: string;
  lineNumber: number;
  voucherNumber: string;
  entryDate: string;
  sourceType: EmployeeStatementSourceType;
  sourceLabel: string;
  narration: string;
  journalNarration: string;
  reference: string | null;
  journalStatus: 'POSTED' | 'REVERSED';
  isReversedOriginal: boolean;
  isReversalEntry: boolean;
  reversalOfId: string | null;
  debit: string;
  credit: string;
  runningBalance: string;
  runningBalanceType: BalanceType;
}

export interface EmployeeAccountStatementReport {
  employee: EmployeeAccountStatementEmployeeInfo;
  ledger: EmployeeAccountStatementLedgerInfo;
  fromDate: string;
  toDate: string;
  generatedAt: string;
  currency: string;
  openingBalance: string;
  openingBalanceType: BalanceType;
  lines: EmployeeAccountStatementLine[];
  totalDebit: string;
  totalCredit: string;
  closingBalance: string;
  closingBalanceType: BalanceType;
  transactionCount: number;
}

// ============================================================================
// PHASE 7: ATTENDANCE, SHIFTS, LEAVE MANAGEMENT & PAYROLL TYPES
// ============================================================================

export type AttendanceStatus = 'PRESENT' | 'ABSENT' | 'HALF_DAY' | 'LATE' | 'ON_LEAVE';
export type AttendanceSource = 'MANUAL' | 'BIOMETRIC' | 'SYSTEM_GENERATED';
export type LeaveStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
export type PayrollStatus = 'DRAFT' | 'PROCESSED' | 'ACCOUNTS_APPROVED' | 'POSTED' | 'CANCELLED';
export type PayslipStatus = 'DRAFT' | 'APPROVED' | 'PAID' | 'CANCELLED';

// Shift Types
export interface ShiftItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  startTime: string; // "HH:mm"
  endTime: string; // "HH:mm"
  isOvernight: boolean;
  graceMinutes: number;
  halfDayMinutes: number;
  isActive: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateShiftRequest {
  code: string;
  name: string;
  startTime: string; // "HH:mm"
  endTime: string; // "HH:mm"
  isOvernight?: boolean;
  graceMinutes?: number;
  halfDayMinutes?: number;
  description?: string | null;
}

export interface UpdateShiftRequest {
  code?: string;
  name?: string;
  startTime?: string;
  endTime?: string;
  isOvernight?: boolean;
  graceMinutes?: number;
  halfDayMinutes?: number;
  description?: string | null;
  isActive?: boolean;
}

// Attendance Types
export interface AttendancePunchEventItem {
  id: string;
  attendanceId: string;
  rawPunchLogId: string | null;
  punchTime: string; // ISO
  inOutMode: PunchInOutMode;
  source: AttendanceSource;
}

export interface AttendanceIntervalItem {
  id: string;
  attendanceId: string;
  sequence: number;
  inEventId: string | null;
  outEventId: string | null;
  checkIn: string | null; // ISO
  checkOut: string | null; // ISO
  durationMinutes: number;
  isComplete: boolean;
}

export interface AttendanceItem {
  id: string;
  companyId: string;
  employeeId: string;
  employeeCode?: string;
  employeeName?: string;
  employeeStatus?: EmployeeStatus | null;
  employeeLastWorkingDate?: string | null;
  shiftId: string | null;
  shiftName?: string | null;
  workDate: string; // YYYY-MM-DD
  checkIn: string | null; // ISO
  checkOut: string | null; // ISO
  status: AttendanceStatus;
  lateMinutes: number;
  overtimeMinutes: number;
  actualWorkedMinutes?: number | null;
  hasIncompletePunch?: boolean;
  punchPairsCount?: number;
  requiredMinutes?: number | null;
  shortTimeMinutes?: number;
  extraTimeMinutes?: number;
  intervals?: AttendanceIntervalItem[];
  punchEvents?: AttendancePunchEventItem[];
  source: AttendanceSource;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAttendanceRequest {
  employeeId: string;
  workDate: string; // YYYY-MM-DD
  checkIn?: string | null;
  checkOut?: string | null;
  shiftId?: string | null;
  status?: AttendanceStatus;
  source?: AttendanceSource;
  notes?: string | null;
}

export interface UpdateAttendanceRequest {
  checkIn?: string | null;
  checkOut?: string | null;
  shiftId?: string | null;
  status?: AttendanceStatus;
  notes?: string | null;
}

// Leave Types
export interface LeaveTypeItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  description: string | null;
  isPaid: boolean;
  defaultAllowance: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLeaveTypeRequest {
  code: string;
  name: string;
  description?: string | null;
  isPaid?: boolean;
  defaultAllowance?: number;
}

export interface UpdateLeaveTypeRequest {
  code?: string;
  name?: string;
  description?: string | null;
  isPaid?: boolean;
  defaultAllowance?: number;
  isActive?: boolean;
}

// Leave Request Types
export interface LeaveRequestItem {
  id: string;
  companyId: string;
  employeeId: string;
  employeeCode?: string;
  employeeName?: string;
  leaveTypeId: string;
  leaveTypeCode?: string;
  leaveTypeName?: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  totalDays: number;
  reason: string | null;
  status: LeaveStatus;
  reviewedByUserId: string | null;
  reviewedByUserName?: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLeaveRequestInput {
  employeeId?: string;
  leaveTypeId: string;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  totalDays?: number;
  reason?: string | null;
}

export interface ReviewLeaveRequestInput {
  rejectionReason?: string;
}

export interface MonthlyLeaveSummaryByType {
  leaveTypeId: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  isPaid: boolean;
  annualAllowance: number;
  monthRequestedDays: number;
  monthApprovedDays: number;
  monthPendingDays: number;
  annualUsedDays: number;
  annualRemainingDays: number;
}

export interface MonthlyShortTimeDayDetail {
  workDate: string;
  requiredMinutes: number;
  actualWorkedMinutes: number;
  shortMinutes: number;
  extraMinutes: number;
  effectiveSalary: string | null;
  dailyRequiredHours: number;
  hourlyRate: string | null;
  deductionAmount: string | null;
}

export type MonthlyReconciliationStatus = 'PROVISIONAL' | 'FINAL_ELIGIBLE';

export interface MonthlyLeaveSummary {
  year: number;
  month: number;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  totalRequestedDays: number;
  approvedDays: number;
  pendingDays: number;
  rejectedDays: number;
  rejectedCount: number;
  pendingCount: number;
  approvedCount: number;
  totalAnnualEntitlement: number;
  annualUsedDays: number;
  annualRemainingBalance: number;
  excessLeaveDays: number;
  monthlyLeaveAllowance: number;
  monthApprovedDays: number;
  monthRemainingLeave: number;
  monthlyExcessLeaveDays: number;
  monthlySalary: string | null;
  dailySalaryRate: string | null;
  hourlySalaryRate: string | null;
  configuredDailyWorkingHours: number | null;
  shiftSchedule: string | null;
  deductibleShortHours: number;
  shortTimeMinutes?: number;
  extraTimeMinutes?: number;
  shortTimeHours?: number;
  extraTimeHours?: number;
  totalRequiredMinutes?: number;
  totalActualWorkedMinutes?: number;
  incompleteAttendanceCount: number;
  excessLeaveDeduction: string | null;
  shortHoursDeduction: string | null;
  totalSalaryDeductions: string | null;
  financialRedacted?: boolean;
  overlappingApprovedDays?: number;
  shortTimeDailyBreakdown?: MonthlyShortTimeDayDetail[];
  warnings?: string[];
  byType: MonthlyLeaveSummaryByType[];
  reconciliationStatus?: MonthlyReconciliationStatus;
  isProvisional?: boolean;
  isMonthEnded?: boolean;
  asOfDate?: string | null;
  companyTimezone?: string | null;
  eligibleForProcessingFrom?: string;
}

// ============================================================================
// PHASE 7.3: PAYROLL BACKEND & CALCULATION ENGINE TYPES
// ============================================================================

export interface PayrollPeriodItem {
  id: string;
  companyId: string;
  month: number;
  year: number;
  name: string | null;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  status: PayrollStatus;
  processedAt: string | null;
  accountsApprovedAt?: string | null;
  accountsApprovedByUserId?: string | null;
  accountsApprovedByUserName?: string | null;
  accountsApprovalNotes?: string | null;
  adminApprovedAt?: string | null;
  adminApprovedByUserId?: string | null;
  adminApprovedByUserName?: string | null;
  postedAt: string | null;
  createdByUserId: string;
  createdByUserName?: string | null;
  totalGross?: string;
  totalDeductions?: string;
  totalNet?: string;
  payslipsCount?: number;
  reconciliationStatus?: MonthlyReconciliationStatus;
  isProvisional?: boolean;
  isMonthEnded?: boolean;
  asOfDate?: string | null;
  companyTimezone?: string | null;
  eligibleForProcessingFrom?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovePayrollAccountsRequest {
  notes?: string | null;
}

export interface CreatePayrollPeriodRequest {
  month: number; // 1-12
  year: number;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  name?: string | null;
}

export interface PayslipReconciliationBreakdown {
  currency: string | null;
  monthlyLeaveAllowance: number | null;
  excessLeaveDeduction: string | null;
  shortHoursDeduction: string | null;
  shortTimeHours: number | null;
  extraTimeHours: number | null;
  extraTimeInformationalOnly: boolean;
  warnings: string[];
}

export interface PayslipItem {
  id: string;
  companyId: string;
  payrollPeriodId: string;
  payrollPeriodName?: string | null;
  payrollPeriodMonth?: number;
  payrollPeriodYear?: number;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  basicSalary: string;
  allowances: string;
  /** Backward-compatible field preserved for API/historical payslip compatibility; always '0.00' for newly calculated payslips. */
  overtimePay: string;
  grossSalary: string;
  deductions: string;
  lossOfPayDeduction: string;
  netSalary: string;
  status: PayslipStatus;
  paymentMethod: string | null;
  paymentDate: string | null;
  ledgerId: string | null;
  ledgerName?: string | null;
  journalEntryId: string | null;
  journalVoucherNumber?: string | null;
  notes: string | null;
  reconciliationBreakdown?: PayslipReconciliationBreakdown | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProcessPayrollRequest {
  employeeIds?: string[];
}

export interface PostPayrollRequest {
  payrollExpenseLedgerId?: string;
  payrollPayableLedgerId?: string;
  deductionsLedgerId?: string;
}

// ============================================================================
// PHASE 8: BIOMETRIC HARDWARE LAN BRIDGE & AUDITABLE PUNCH INGESTION
// ============================================================================

export type BiometricTerminalStatus = 'ONLINE' | 'OFFLINE' | 'ERROR' | 'DEACTIVATED';
export type BiometricVerifyType = 'FINGERPRINT' | 'CARD' | 'PASSWORD' | 'FACE';
export type PunchInOutMode = 'CHECK_IN' | 'CHECK_OUT' | 'BREAK_OUT' | 'BREAK_IN';
export type PunchSyncStatus = 'PENDING' | 'PROCESSED' | 'IGNORED' | 'ERROR';

export type BiometricConnectionTestStatus =
  | 'TCP_REACHABLE'
  | 'BRIDGE_MANAGED'
  | 'UNREACHABLE'
  | 'INVALID_CONFIG'
  | 'DEACTIVATED';

export type BiometricUserSyncJobStatus = 'IDLE' | 'QUEUED' | 'RUNNING' | 'SUCCESS' | 'FAILED';

export type BiometricBridgeProcessStatus = 'ONLINE' | 'OFFLINE';

export type BiometricDeviceConnectionStatus = 'CONNECTED' | 'DISCONNECTED' | 'DEACTIVATED';

export interface BiometricUserSyncJob {
  jobId: string;
  status: Exclude<BiometricUserSyncJobStatus, 'IDLE'>;
  requestedAt: string;
  requestedByUserId?: string | null;
  claimedAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  timeoutAt: string;
  attempts: number;
  maxAttempts: number;
  discoveredCount?: number | null;
  syncedCount?: number | null;
  error?: string | null;
  bridgeHost?: string | null;
}

export interface BiometricTerminalItem {
  id: string;
  companyId: string;
  branchId?: string | null;
  branchCode?: string | null;
  branchName?: string | null;
  deviceCode?: string | null;
  deviceSerialNumber: string;
  name: string;
  manufacturer?: string | null;
  terminalModel: string;
  protocol?: BiometricProtocolType | null;
  ipAddress: string | null;
  port: number;
  location: string | null;
  apiKeyPrefix: string;
  status: BiometricTerminalStatus;
  lastHeartbeatAt: string | null;
  lastSyncAt: string | null;
  firmwareVersion: string | null;
  registeredByUserId: string;
  registeredByUserName?: string | null;
  isActive: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  // Separated Bridge Process vs Physical Device vs User Sync statuses
  bridgeStatus?: BiometricBridgeProcessStatus;
  deviceConnectionStatus?: BiometricDeviceConnectionStatus;
  deviceReachable?: boolean;
  lastDeviceContactAt?: string | null;
  userSyncStatus?: BiometricUserSyncJobStatus;
  userSyncJob?: BiometricUserSyncJob | null;
  // Bridge telemetry (persisted non-destructively via CompanySetting)
  bridgeConnected?: boolean;
  bridgeHost?: string | null;
  bridgeVersion?: string | null;
  lastBridgeHeartbeatAt?: string | null;
  lastSyncAttemptAt?: string | null;
  lastConnectionError?: string | null;
  lastProcessedPunchCount?: number;
  lastTestConnectionAt?: string | null;
  lastTestConnectionStatus?: BiometricConnectionTestStatus | null;
  lastTestConnectionMessage?: string | null;
  syncRequestedAt?: string | null;
  platform?: string | null;
  fingerprintAlgorithm?: string | null;
  lastUserSyncAt?: string | null;
  lastUserSyncAttemptAt?: string | null;
  lastUserSyncError?: string | null;
  discoveredUserCount?: number | null;
  syncedUserCount?: number | null;
  userSyncRequestedAt?: string | null;
  // Bridge sync-mode & punch observability telemetry
  syncMode?: 'USER_SYNC_ONLY' | 'FULL' | null;
  punchSyncBlocked?: boolean | null;
  punchSyncBlockReason?: string | null;
  effectiveCutoffIso?: string | null;
  pendingQueueSize?: number | null;
  lastFilteredHistoricalCount?: number | null;
  lastSkippedBeforeWatermarkCount?: number | null;
  lastSkippedDuplicateCount?: number | null;
  lastPulledRecordCount?: number | null;
  lastUploadedPunchCount?: number | null;
  lastDuplicatePunchCount?: number | null;
  lastSyncedPunchTimeIso?: string | null;
  latestPulledPunchTimeIso?: string | null;
  lastAutoReconcileAt?: string | null;
  lastAutoReconcileError?: string | null;
}

export interface CreateBiometricTerminalRequest {
  deviceSerialNumber: string;
  deviceCode?: string | null;
  name: string;
  branchId?: string | null;
  manufacturer?: string | null;
  terminalModel?: string;
  protocol?: BiometricProtocolType | null;
  ipAddress?: string | null;
  port?: number;
  location?: string | null;
  notes?: string | null;
}

export interface UpdateBiometricTerminalRequest {
  branchId?: string | null;
  deviceCode?: string | null;
  name?: string;
  manufacturer?: string | null;
  terminalModel?: string;
  protocol?: BiometricProtocolType | null;
  ipAddress?: string | null;
  port?: number;
  location?: string | null;
  notes?: string | null;
}

export interface CreateBiometricTerminalResponse {
  terminal: BiometricTerminalItem;
  apiKey: string; // Plaintext token returned ONCE upon creation
}

export interface RotateBiometricKeyResponse {
  success: boolean;
  terminal: BiometricTerminalItem;
  apiKey: string; // Plaintext token returned ONCE upon key rotation
}

export interface DeactivateBiometricTerminalResponse {
  success: boolean;
  terminal: BiometricTerminalItem;
}

export interface RawPunchEventInput {
  devicePunchId?: string | null;
  userEnrollmentId: string;
  punchTime: string; // ISO 8601 UTC timestamp
  verifyType?: BiometricVerifyType;
  inOutMode?: PunchInOutMode;
}

export interface BatchPunchSubmissionRequest {
  punches: RawPunchEventInput[];
  deviceSerialNumber?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
}

export interface BatchPunchReconciliationSummary {
  attempted: number;
  processed: number;
  pending: number;
  ignored: number;
  errors: number;
  failed: boolean;
  errorMessage?: string | null;
}

export interface BatchPunchSubmissionResponse {
  success: boolean;
  totalReceived: number;
  inserted: number;
  duplicates: number;
  rejectedHistorical?: number;
  rejectedFuture?: number;
  unmappedEmployees: number;
  effectiveCutoffIso?: string;
  effectiveUpperBoundIso?: string;
  companyTimezone?: string;
  terminalId: string;
  terminalName: string;
  reconciliation?: BatchPunchReconciliationSummary;
}

export type BiometricHealthState =
  | 'Healthy'
  | 'Degraded'
  | 'Blocked'
  | 'Disconnected'
  | 'Reconciliation Pending'
  | 'Reconciliation Failed';

export interface AutoCheckoutSchedulerStatus {
  running: boolean;
  inFlightCycle: boolean;
  pollIntervalMs: number;
  startedAt: string | null;
  lastTickAt: string | null;
  lastSuccessfulCycleAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  dbUnavailable: boolean;
  lastCycleSummary: {
    evaluatedCompanies: number;
    dueCompanies: number;
    recoveredCompanyDates: number;
    totalAutoCheckedOut: number;
    totalSkipped: number;
    errorCount: number;
  } | null;
}

export type PayrollSchedulerErrorCode =
  | 'DATABASE_UNAVAILABLE'
  | 'COMPANY_TIMEZONE_MISSING'
  | 'COMPANY_TIMEZONE_INVALID'
  | 'COMPANY_TIMEZONE_LOOKUP_FAILED'
  | 'PAYROLL_MONTH_NOT_ENDED'
  | 'LEGACY_PARTIAL_PERIOD_SKIPPED'
  | 'LOCK_ACQUISITION_FAILED'
  | 'PAYROLL_VALIDATION_FAILED'
  | 'SCHEDULER_PROCESSING_ERROR';

export interface PayrollMonthEndSchedulerStatus {
  running: boolean;
  inFlightCycle: boolean;
  pollIntervalMs: number;
  triggerLocalTime: string;
  shellStrategy: 'S-1';
  startedAt: string | null;
  lastTickAt: string | null;
  lastSuccessfulCycleAt: string | null;
  lastError: string | null;
  lastErrorCode: PayrollSchedulerErrorCode | null;
  lastErrorAt: string | null;
  dbUnavailable: boolean;
  lastCycleSummary: {
    evaluatedCompanies: number;
    processedPeriods: number;
    skippedNonDraft: number;
    skippedInvalidLegacy: number;
    lockContended: number;
    missingShellNotifications: number;
    deferredBackoff: number;
    errorCount: number;
  } | null;
}

export interface CompanyPayrollMonthEndSchedulerStatus {
  scope: 'COMPANY';
  companyId: string;
  running: boolean;
  inFlightCycle: boolean;
  pollIntervalMs: number;
  triggerLocalTime: string;
  shellStrategy: 'S-1';
  startedAt: string | null;
  lastTickAt: string | null;
  lastSuccessfulCycleAt: string | null;
  lastError: string | null;
  lastErrorCode: PayrollSchedulerErrorCode | null;
  lastErrorAt: string | null;
  dbUnavailable: boolean;
  lastCycleSummary: {
    processedPeriods: number;
    skippedNonDraft: number;
    skippedInvalidLegacy: number;
    lockContended: number;
    missingShellNotifications: number;
    deferredBackoff: number;
    errorCount: number;
  } | null;
}

export interface BiometricTerminalHealthItem {
  terminalId: string;
  name: string;
  deviceSerialNumber: string;
  ipAddress: string | null;
  port: number;
  isActive: boolean;
  healthState: BiometricHealthState;
  bridgeStatus: BiometricBridgeProcessStatus;
  bridgeConnected: boolean;
  bridgeHost: string | null;
  bridgeVersion: string | null;
  deviceConnectionStatus: BiometricDeviceConnectionStatus;
  deviceReachable: boolean;
  syncMode: 'USER_SYNC_ONLY' | 'FULL' | 'UNKNOWN';
  punchPollingEnabled: boolean;
  punchSyncBlocked: boolean;
  punchSyncBlockReason: string | null;
  effectiveCutoffIso: string | null;
  lastDeviceContactAt: string | null;
  lastHeartbeatAt: string | null;
  lastSyncAt: string | null;
  lastSyncAttemptAt: string | null;
  lastSyncedPunchTimeIso: string | null;
  latestPulledPunchTimeIso: string | null;
  lastPulledRecordCount: number | null;
  lastProcessedPunchCount: number;
  lastUploadedPunchCount: number | null;
  lastDuplicatePunchCount: number | null;
  lastFilteredHistoricalCount: number | null;
  lastSkippedBeforeWatermarkCount: number | null;
  lastSkippedDuplicateCount: number | null;
  pendingQueueSize: number | null;
  currentDayRawPunchesPending: number;
  currentDayRawPunchesPendingMapped: number;
  currentDayRawPunchesPendingUnmapped: number;
  currentDayRawPunchesErrors: number;
  currentDayRawPunchesProcessed: number;
  lastAutoReconcileAt: string | null;
  lastAutoReconcileError: string | null;
  lastConnectionError: string | null;
}

export interface BiometricHealthDiagnosticsResponse {
  checkedAt: string;
  overallHealthState: BiometricHealthState;
  companyTimezone: string | null;
  currentDayStartUtc: string | null;
  currentDayUpperBoundUtc: string | null;
  summary: {
    totalTerminals: number;
    activeTerminals: number;
    healthyTerminals: number;
    blockedTerminals: number;
    disconnectedTerminals: number;
    currentDayRawPunchesPending: number;
    currentDayRawPunchesPendingMapped: number;
    currentDayRawPunchesPendingUnmapped: number;
    currentDayRawPunchesErrors: number;
    currentDayRawPunchesProcessed: number;
    historicalPendingIgnoredCount: number;
  };
  terminals: BiometricTerminalHealthItem[];
  recentReconciliationErrors: Array<{
    punchId: string;
    terminalId: string;
    userEnrollmentId: string;
    punchTime: string;
    errorMessage: string | null;
    updatedAt: string;
  }>;
  autoCheckoutScheduler: AutoCheckoutSchedulerStatus;
}

export interface TerminalHeartbeatRequest {
  firmwareVersion?: string;
  monitoredDevicesCount?: number;
  onlineDevicesCount?: number;
  timestamp?: string;
  bridgeConnected?: boolean;
  bridgeHost?: string;
  bridgeVersion?: string;
  bridgePid?: number;
  deviceReachable?: boolean;
  lastDeviceContactAt?: string | null;
  deviceSerialNumber?: string;
  platform?: string;
  fingerprintAlgorithm?: string;
  lastConnectionError?: string | null;
  lastProcessedPunchCount?: number;
  lastSyncAttemptAt?: string;
  lastSyncAt?: string;
  syncMode?: 'USER_SYNC_ONLY' | 'FULL';
  punchSyncBlocked?: boolean;
  punchSyncBlockReason?: string | null;
  effectiveCutoffIso?: string | null;
  pendingQueueSize?: number;
  lastFilteredHistoricalCount?: number;
  lastSkippedBeforeWatermarkCount?: number;
  lastSkippedDuplicateCount?: number;
  lastPulledRecordCount?: number;
  lastUploadedPunchCount?: number;
  lastDuplicatePunchCount?: number;
  lastSyncedPunchTimeIso?: string | null;
  latestPulledPunchTimeIso?: string | null;
  lastUserSyncAt?: string | null;
  lastUserSyncAttemptAt?: string | null;
  lastUserSyncError?: string | null;
  discoveredUserCount?: number | null;
  syncedUserCount?: number | null;
  deviceUsers?: Array<{
    uid?: number;
    enrollmentId: string;
    name?: string | null;
    cardNo?: string | null;
  }>;
}

export interface PendingUserSyncJobSummary {
  jobId: string;
  requestedAt: string;
  attempts: number;
  maxAttempts: number;
  timeoutAt: string;
}

export interface TerminalHeartbeatResponse {
  success: boolean;
  serverTime: string;
  terminalId: string;
  terminalName: string;
  status: BiometricTerminalStatus;
  bridgeStatus?: BiometricBridgeProcessStatus;
  deviceConnectionStatus?: BiometricDeviceConnectionStatus;
  syncRequested?: boolean;
  syncRequestedAt?: string | null;
  userSyncRequested?: boolean;
  userSyncRequestedAt?: string | null;
  pendingUserSyncJob?: PendingUserSyncJobSummary | null;
}

export interface ClaimUserSyncJobRequest {
  deviceSerialNumber?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
}

export interface ClaimUserSyncJobResponse {
  success: boolean;
  claimed: boolean;
  terminalId: string;
  job: BiometricUserSyncJob | null;
}

export interface ReportUserSyncJobFailureRequest {
  jobId?: string;
  deviceSerialNumber?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
  error: string;
  retryable?: boolean;
  deviceReachable?: boolean;
}

export interface ReportUserSyncJobFailureResponse {
  success: boolean;
  terminalId: string;
  job: BiometricUserSyncJob | null;
}

export interface SyncDeviceUsersRequest {
  jobId?: string;
  bridgeDaemonRunning?: boolean;
  deviceUsers: Array<{
    uid?: number;
    enrollmentId: string;
    name?: string | null;
    cardNo?: string | null;
  }>;
  deviceSerialNumber?: string;
  discoveredCount?: number;
  discoveredAt?: string;
  bridgeHost?: string;
  bridgeVersion?: string;
}

export interface SyncDeviceUsersResponse {
  success: boolean;
  terminalId: string;
  terminalName: string;
  discoveredCount: number;
  syncedCount: number;
  syncedAt: string;
  job?: BiometricUserSyncJob | null;
}

export interface TestBiometricConnectionResponse {
  success: boolean;
  status: BiometricConnectionTestStatus;
  checkedAt: string;
  latencyMs: number | null;
  message: string;
  terminal: BiometricTerminalItem;
}

export interface TriggerTerminalSyncResponse {
  success: boolean;
  bridgeSyncQueued: boolean;
  syncRequestedAt: string;
  message: string;
  terminal: BiometricTerminalItem;
  reconciliation: PunchReconciliationResponse;
}

export interface TriggerTerminalUserSyncResponse {
  success: boolean;
  bridgeUserSyncQueued: boolean;
  deduplicated?: boolean;
  userSyncRequestedAt: string;
  message: string;
  job: BiometricUserSyncJob;
  terminal: BiometricTerminalItem;
  deviceUsers: DeviceEnrolledUserItem[];
}

export interface TerminalUserSyncStatusResponse {
  terminalId: string;
  bridgeStatus: BiometricBridgeProcessStatus;
  deviceConnectionStatus: BiometricDeviceConnectionStatus;
  userSyncStatus: BiometricUserSyncJobStatus;
  job: BiometricUserSyncJob | null;
  terminal: BiometricTerminalItem;
  deviceUsers: DeviceEnrolledUserItem[];
}

// ============================================================================
// PHASE 8.2: PUNCH RECONCILIATION & SYNC SERVICE TYPES
// ============================================================================

export interface RawPunchLogItem {
  id: string;
  companyId: string;
  terminalId: string;
  terminalName?: string | null;
  deviceSerialNumber?: string | null;
  devicePunchId: string | null;
  userEnrollmentId: string;
  punchTime: string;
  verifyType: BiometricVerifyType;
  inOutMode: PunchInOutMode;
  attendanceDirection?: PunchInOutMode | null;
  syncStatus: PunchSyncStatus;
  errorMessage: string | null;
  idempotencyKey: string;
  matchedEmployeeId: string | null;
  matchedEmployeeCode?: string | null;
  matchedEmployeeName?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PunchReconciliationOptions {
  terminalId?: string;
  userEnrollmentId?: string;
  employeeId?: string;
  punchId?: string;
  batchSize?: number;
  retryErrors?: boolean;
  keepUnmappedPending?: boolean;
  mappedOnly?: boolean;
  fromPunchTime?: string | Date;
  toPunchTime?: string | Date;
  allowHistorical?: boolean;
  requireCompanyWide?: boolean;
}

export interface PunchReconciliationItemResult {
  punchId: string;
  userEnrollmentId: string;
  matchedEmployeeId: string | null;
  workDate: string | null;
  status: PunchSyncStatus;
  message?: string | null;
}

export interface PunchReconciliationResponse {
  success: boolean;
  totalEvaluated: number;
  processed: number;
  pending?: number;
  ignored: number;
  errors: number;
  effectiveCutoffIso?: string;
  effectiveToIso?: string;
  companyTimezone?: string;
  historicalMode?: boolean;
  results: PunchReconciliationItemResult[];
}

export interface PunchSyncSummaryResponse {
  pendingCount: number;
  processedCount: number;
  ignoredCount: number;
  errorCount: number;
  totalCount: number;
  lastSyncAt: string | null;
}

// ============================================================================
// STAGE 1.4: WORKING HOURS LOGOUT SUMMARY & ADMIN NOTIFICATIONS
// ============================================================================

export type WorkingHoursStatus =
  | 'HOURS_COMPLETED'
  | 'SHORT_HOURS'
  | 'OVERTIME'
  | 'INCOMPLETE_ATTENDANCE'
  | 'MISSING_CHECK_IN'
  | 'NO_SHIFT_ASSIGNED'
  | 'DATA_REQUIRES_REVIEW';

export interface WorkingHoursSummary {
  workDate: string;
  timezone: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  shiftId: string | null;
  shiftName: string | null;
  shiftSchedule: string | null;
  expectedDurationHours: number | null;
  checkIn: string | null;
  checkOut: string | null;
  workedDurationHours: number | null;
  actualWorkedMinutes?: number | null;
  punchPairsCount?: number;
  hasIncompletePunch?: boolean;
  shortDurationMinutes: number;
  overtimeDurationMinutes: number;
  status: WorkingHoursStatus;
  statusMessage: string;
  requiresAttendanceAction: boolean;
}

export type AdminNotificationType =
  | 'HOURS_COMPLETED'
  | 'SHORT_HOURS'
  | 'INCOMPLETE_PUNCH'
  | 'NO_SHIFT_ASSIGNED'
  | 'ATTENDANCE_REVIEW_REQUIRED';

export interface AdminNotificationItem {
  id: string;
  companyId: string;
  type: AdminNotificationType;
  severity: 'INFO' | 'WARN' | 'ERROR';
  title: string;
  message: string;
  employeeId: string;
  employeeName: string;
  employeeCode: string;
  workDate: string;
  actionUrl: string;
  createdAt: string;
}

// ============================================================================
// Phase 12B Batch 1: Unified Persistent In-App Notifications
// ============================================================================

export type NotificationAudience = 'ADMIN_ONLY' | 'TARGET_USER';

export type NotificationSeverity = 'INFO' | 'WARN' | 'ERROR';

export type NotificationEventStatus = 'ACTIVE' | 'RESOLVED' | 'CANCELLED';

export interface PersistentNotificationItem {
  id: string;
  companyId: string;
  type: string;
  severity: NotificationSeverity;
  audience: NotificationAudience;
  title: string;
  message: string;
  actionUrl: string | null;
  status: NotificationEventStatus;
  isRead: boolean;
  readAt: string | null;
  isDismissed: boolean;
  dismissedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationListResponse {
  items: PersistentNotificationItem[];
  total: number;
  unreadCount: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface NotificationMutationResponse {
  id: string;
  isRead: boolean;
  readAt: string | null;
  isDismissed: boolean;
  dismissedAt: string | null;
  unreadCount: number;
}

export interface NotificationReadAllResponse {
  markedReadCount: number;
  unreadCount: number;
}

export interface NotificationUnreadCountResponse {
  unreadCount: number;
}

// ============================================================================
// Phase 2B: Web Push Subscription API & Lifecycle Contracts
// ============================================================================

export interface PushClientConfigResponse {
  enabled: boolean;
  vapidPublicKey: string | null;
  maxSubscriptionsPerUser: number;
  testPushEnabled?: boolean;
}

export interface SendTestPushResponse {
  dispatched: boolean;
  attemptedCount: number;
  deliveredCount: number;
  failedCount: number;
  deactivatedCount: number;
  message: string;
}

export interface RegisterPushSubscriptionRequest {
  endpoint: string;
  expirationTime?: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceLabel?: string | null;
  platform?: string | null;
}

export interface PushSubscriptionSummaryResponse {
  id: string;
  endpointHash: string;
  deviceLabel: string | null;
  platform: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DeletePushSubscriptionResponse {
  success: true;
  deactivated: boolean;
}

export interface DeleteAllPushSubscriptionsResponse {
  success: true;
  deactivatedCount: number;
}

// ============================================================================
// Phase 2.3: Company Bank Accounts (Masked at API Boundary)
// ============================================================================

export interface CompanyBankAccountItem {
  id: string;
  companyId: string;
  bankName: string;
  accountHolderName: string;
  accountNumber: string; // Masked e.g. "•••• •••• 1234"
  routingCode: string | null; // Masked e.g. "•••••5678"
  branchName: string | null;
  swiftBic: string | null;
  iban: string | null; // Masked e.g. "GB•• •••• •••• 1234"
  upiId: string | null; // Masked e.g. "ac•••@icici"
  accountType: string | null;
  currency: string;
  isDefault: boolean;
  isActive: boolean;
  showOnInvoices: boolean;
  showOnQuotations: boolean;
  ledgerId?: string | null;
  ledgerCode?: string | null;
  ledgerName?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCompanyBankAccountRequest {
  bankName: string;
  accountHolderName: string;
  accountNumber: string;
  routingCode?: string | null;
  branchName?: string | null;
  swiftBic?: string | null;
  iban?: string | null;
  upiId?: string | null;
  accountType?: string | null;
  currency?: string;
  isDefault?: boolean;
  showOnInvoices?: boolean;
  showOnQuotations?: boolean;
  ledgerId?: string | null;
}

export interface UpdateCompanyBankAccountRequest {
  bankName?: string;
  accountHolderName?: string;
  accountNumber?: string;
  routingCode?: string | null;
  branchName?: string | null;
  swiftBic?: string | null;
  iban?: string | null;
  upiId?: string | null;
  accountType?: string | null;
  currency?: string;
  isDefault?: boolean;
  showOnInvoices?: boolean;
  showOnQuotations?: boolean;
  ledgerId?: string | null;
}

// ============================================================================
// EMPLOYEE EXPENSE CLAIMS & REIMBURSEMENTS TYPES
// ============================================================================

export type ExpenseClaimStatus =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'MANAGER_APPROVED'
  | 'ACCOUNTS_APPROVED'
  | 'CREDITED_TO_LEDGER'
  | 'PAID'
  | 'REJECTED'
  | 'CANCELLED';

export type ExpenseCategory =
  | 'TRAVEL'
  | 'MEALS'
  | 'LODGING'
  | 'OFFICE_SUPPLIES'
  | 'COMMUNICATION'
  | 'SOFTWARE'
  | 'TRAINING'
  | 'OTHER';

export type ExpensePaymentMethod = 'BANK_TRANSFER' | 'CHEQUE' | 'CASH';

export interface ExpenseClaimAttachmentItem {
  id: string;
  claimId?: string | null;
  companyId: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  uploadedByUserId: string;
  createdAt: string;
}

export interface ExpenseClaimLineItem {
  id: string;
  claimId: string;
  companyId: string;
  category: ExpenseCategory;
  description: string;
  expenseDate: string;
  amount: number;
  merchant?: string | null;
  expenseLedgerId?: string | null;
  expenseLedgerName?: string | null;
  attachmentId?: string | null;
  attachment?: ExpenseClaimAttachmentItem | null;
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseClaimEventItem {
  id: string;
  claimId: string;
  companyId: string;
  action: string;
  fromStatus?: ExpenseClaimStatus | null;
  toStatus: ExpenseClaimStatus;
  actorUserId: string;
  actorName?: string;
  notes?: string | null;
  createdAt: string;
}

export interface ExpenseClaimItem {
  id: string;
  companyId: string;
  claimNumber: string;
  employeeId: string;
  employeeName?: string;
  employeeCode?: string;
  departmentName?: string;
  title: string;
  description?: string | null;
  originalExpenseDate: string;
  currency: string;
  totalAmount: number;
  status: ExpenseClaimStatus;
  managerId?: string | null;
  managerName?: string | null;
  managerApprovedAt?: string | null;
  managerApprovedById?: string | null;
  managerApprovedByName?: string | null;
  accountsApprovedAt?: string | null;
  accountsApprovedById?: string | null;
  accountsApprovedByName?: string | null;
  employeeLedgerId?: string | null;
  employeeLedgerCode?: string | null;
  employeeLedgerName?: string | null;
  payableLedgerId?: string | null;
  payableLedgerCode?: string | null;
  payableLedgerName?: string | null;
  isSettledViaEmployeeLedger?: boolean;
  canRecordLegacyReimbursement?: boolean;
  journalEntryId?: string | null;
  journalVoucherNumber?: string | null;
  paidAt?: string | null;
  paidById?: string | null;
  paidByName?: string | null;
  paymentJournalEntryId?: string | null;
  paymentJournalVoucherNumber?: string | null;
  paymentReference?: string | null;
  paymentMethod?: ExpensePaymentMethod | null;
  bankAccountId?: string | null;
  rejectionReason?: string | null;
  returnReason?: string | null;
  lines: ExpenseClaimLineItem[];
  attachments: ExpenseClaimAttachmentItem[];
  events: ExpenseClaimEventItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateExpenseClaimLineInput {
  category: ExpenseCategory;
  description: string;
  expenseDate: string;
  amount: number;
  merchant?: string | null;
  expenseLedgerId?: string | null;
  attachmentId?: string | null;
}

export interface CreateExpenseClaimRequest {
  title: string;
  description?: string | null;
  originalExpenseDate: string;
  currency?: string;
  managerId?: string | null;
  lines: CreateExpenseClaimLineInput[];
  submitImmediately?: boolean;
}

export interface UpdateExpenseClaimRequest {
  title?: string;
  description?: string | null;
  originalExpenseDate?: string;
  managerId?: string | null;
  lines?: CreateExpenseClaimLineInput[];
}

export interface ReviewExpenseClaimRequest {
  decision: 'APPROVE' | 'REJECT' | 'RETURN';
  reason?: string;
  payableLedgerId?: string; // For accounts review
  expenseLedgerId?: string; // Fallback default expense ledger if not per-line
}

export interface PayExpenseClaimRequest {
  bankAccountId?: string;
  bankLedgerId?: string;
  paymentMethod: ExpensePaymentMethod;
  paymentReference?: string;
  paymentDate?: string;
}

export interface ExpenseSummaryReport {
  totalClaimsCount: number;
  draftCount: number;
  submittedCount: number;
  managerApprovedCount: number;
  accountsApprovedCount: number;
  creditedToLedgerCount: number;
  paidCount: number;
  rejectedCount: number;
  cancelledCount?: number;
  totalPendingAmount: number;
  totalApprovedUnpaidAmount: number;
  totalCreditedToLedgerAmount: number;
  totalReimbursedAmount: number;
  actualSpend?: number;
  pendingSpend?: number;
  actualSpendFormatted?: string;
  pendingSpendFormatted?: string;
  byCategory: Array<{
    category: ExpenseCategory;
    amount: number;
    count: number;
    actualAmount?: number;
    actualCount?: number;
    pendingAmount?: number;
    pendingCount?: number;
  }>;
  byDepartment: Array<{
    departmentId: string;
    departmentName: string;
    amount: number;
    count: number;
    actualAmount?: number;
    actualCount?: number;
    pendingAmount?: number;
    pendingCount?: number;
  }>;
}

export interface ExpenseCapabilitiesResponse {
  canManagerApprove: boolean;
  canAccountsApprove: boolean;
  canRecordLegacyPayment: boolean;
  canViewAccounting: boolean;
  canViewCompanyBankAccounts: boolean;
  canViewEmployees: boolean;
  currentEmployeeId: string | null;
}

// ==========================================
// Phase 2: General Payment Voucher Types
// ==========================================

export type PaymentVoucherCategory =
  | 'SALARY_EMPLOYEE'
  | 'PURCHASE_ITEM'
  | 'SUPPLIER_VENDOR'
  | 'EXPENSE_PAYMENT'
  | 'EMPLOYEE_ADVANCE'
  | 'OTHER_LEDGER';

export type PaymentVoucherStatus =
  | 'DRAFT'
  | 'APPROVED'
  | 'POSTED'
  | 'REVERSED'
  | 'CANCELLED';

export interface PaymentVoucherEligibleLedgerItem {
  id: string;
  code?: string | null;
  name: string;
  groupId: string;
  groupName: string;
  rootType: AccountRootType;
  currency: string;
  employeeId?: string | null;
  isEmployeeMainLedger?: boolean;
  allowsContinuousDebit?: boolean;
  paymentClassification?: PaymentLedgerClassification | null;
  supportsOutstandingBalance: boolean;
  outstandingBalance: string | null;
  outstandingBalanceLabel: string;
  netPayableBalance?: string | null;
  currentBalance?: string | null;
  currentBalanceType?: 'CREDIT' | 'DEBIT' | 'ZERO';
  reservedExpenseClaimAmount?: string | null;
}

export interface PaymentVoucherSourceAccountItem {
  id: string;
  sourceType: 'CASH' | 'BANK';
  bankAccountId: string | null;
  ledgerId: string | null;
  ledgerCode?: string | null;
  ledgerName: string;
  groupName?: string | null;
  bankName?: string | null;
  accountHolderName?: string | null;
  accountNumber?: string | null;
  accountType?: string | null;
  currency?: string | null;
  isDefault?: boolean;
  isDefaultCash?: boolean;
  isMapped: boolean;
}

export interface PaymentVoucherEligibleLedgersResponse {
  category: PaymentVoucherCategory;
  ledgers: PaymentVoucherEligibleLedgerItem[];
  advanceLedgers: Array<{
    id: string;
    code?: string | null;
    name: string;
    groupName: string;
    paymentClassification?: PaymentLedgerClassification | null;
  }>;
  paymentSources?: PaymentVoucherSourceAccountItem[];
  cashLedgers?: ContraEligibleLedgerItem[];
  bankAccounts?: CompanyBankAccountItem[];
  defaultCashLedgerId?: string | null;
}

export interface PaymentVoucherLineItem {
  id: string;
  paymentVoucherId: string;
  lineNumber: number;
  ledgerId: string;
  ledgerCode?: string | null;
  ledgerName: string;
  ledgerRootType?: AccountRootType;
  ledgerClassification?: PaymentLedgerClassification | null;
  ledgerEmployeeId?: string | null;
  isContinuousEmployeeLedger?: boolean;
  advanceLedgerId?: string | null;
  advanceLedgerCode?: string | null;
  advanceLedgerName?: string | null;
  amount: string;
  outstandingBalanceSnapshot?: string | null;
  outstandingBalanceSnapshotType?: 'CREDIT' | 'DEBIT' | 'ZERO';
  settlementAmount?: string | null;
  excessAdvanceAmount?: string | null;
  description?: string | null;
  referenceNumber?: string | null;
}

export interface PaymentVoucherLineInput {
  ledgerId: string;
  advanceLedgerId?: string | null;
  amount: string | number;
  settlementAmount?: string | number | null;
  excessAdvanceAmount?: string | number | null;
  description?: string | null;
  referenceNumber?: string | null;
}

export interface PaymentVoucherItem {
  id: string;
  companyId: string;
  branchId?: string | null;
  voucherNumber: string;
  voucherDate: string;
  category: PaymentVoucherCategory;
  payeeName?: string | null;
  paidToLedgerId: string | null;
  paidToLedgerCode?: string | null;
  paidToLedgerName: string;
  paidToLedgerRootType?: AccountRootType;
  paidToLedgerClassification?: PaymentLedgerClassification | null;
  paidToLedgerEmployeeId?: string | null;
  isContinuousEmployeeLedger?: boolean;
  advanceLedgerId?: string | null;
  advanceLedgerCode?: string | null;
  advanceLedgerName?: string | null;
  bankAccountId: string | null;
  bankAccountName: string;
  bankAccountMaskedNumber?: string | null;
  paymentFromLedgerId: string | null;
  paymentFromLedgerCode?: string | null;
  paymentFromLedgerName: string;
  currency: string;
  amount: string | null;
  financialRedacted?: boolean;
  supportsOutstandingBalance: boolean;
  outstandingBalanceSnapshot?: string | null;
  outstandingBalanceSnapshotType?: 'CREDIT' | 'DEBIT' | 'ZERO';
  currentOutstandingBalance?: string | null;
  currentSignedBalance?: string | null;
  currentBalanceType?: 'CREDIT' | 'DEBIT' | 'ZERO';
  settlementAmount?: string | null;
  excessAdvanceAmount?: string | null;
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  narration: string;
  status: PaymentVoucherStatus;
  idempotencyKey?: string | null;
  fiscalPeriodId?: string | null;
  finalSettlementId?: string | null;
  finalSettlementNumber?: string | null;
  journalEntryId?: string | null;
  journalVoucherNumber?: string | null;
  reversalJournalEntryId?: string | null;
  reversalJournalVoucherNumber?: string | null;
  createdByUserId: string;
  createdByUserName?: string | null;
  approvedByUserId?: string | null;
  approvedByUserName?: string | null;
  approvedAt?: string | null;
  postedByUserId?: string | null;
  postedByUserName?: string | null;
  postedAt?: string | null;
  reversedByUserId?: string | null;
  reversedByUserName?: string | null;
  reversedAt?: string | null;
  reversalReason?: string | null;
  createdAt: string;
  updatedAt: string;
  lines?: PaymentVoucherLineItem[];
  lineCount?: number;
}

export interface CreatePaymentVoucherRequest {
  voucherDate: string;
  category: PaymentVoucherCategory;
  payeeName?: string | null;
  paidToLedgerId?: string;
  advanceLedgerId?: string | null;
  bankAccountId?: string | null;
  paymentFromLedgerId?: string | null;
  amount?: string | number;
  paymentMethod: PaymentMethod;
  referenceNumber?: string | null;
  narration: string;
  idempotencyKey?: string | null;
  finalSettlementId?: string | null;
  lines?: PaymentVoucherLineInput[];
}

export interface UpdatePaymentVoucherRequest {
  voucherDate?: string;
  category?: PaymentVoucherCategory;
  payeeName?: string | null;
  paidToLedgerId?: string;
  advanceLedgerId?: string | null;
  bankAccountId?: string | null;
  paymentFromLedgerId?: string | null;
  amount?: string | number;
  paymentMethod?: PaymentMethod;
  referenceNumber?: string | null;
  narration?: string;
  finalSettlementId?: string | null;
  lines?: PaymentVoucherLineInput[];
}

export interface ReversePaymentVoucherRequest {
  reason: string;
}

export interface ReturnPaymentVoucherToDraftRequest {
  reason: string;
}

export interface CancelPaymentVoucherRequest {
  reason: string;
}

// ==========================================
// Batch 9: Reports & Financial Controls Types
// ==========================================

export interface FiscalPeriodBlockerSummary {
  draftJournalCount: number;
  draftOrApprovedPaymentVoucherCount: number;
  sampleDraftJournals: Array<{ id: string; voucherNumber: string; entryDate: string }>;
  samplePaymentVouchers: Array<{ id: string; voucherNumber: string; voucherDate: string; status: string }>;
}

export interface FiscalPeriodItem extends FiscalPeriodData {
  closedByUserName?: string | null;
  journalCount?: number;
  blockers?: FiscalPeriodBlockerSummary;
  createdAt?: string;
}

export interface CreateFiscalPeriodRequest {
  periodName: string;
  fiscalYear: number;
  periodNumber: number;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
}

export interface GenerateFiscalYearPeriodsRequest {
  fiscalYear: number;
  startMonth?: number; // 1..12, defaults to company.fiscalYearStartMonth
}

export interface CloseFiscalPeriodRequest {
  reason?: string;
}

export interface ReopenFiscalPeriodRequest {
  reason: string;
}

export interface LockFiscalPeriodRequest {
  reason?: string;
}

export interface FinancialControlsSettings {
  manualJournalFourEyesEnabled: boolean;
  contraFourEyesEnabled: boolean;
  dateWindowControlEnabled: boolean;
  maxBackdateDays: number | null;
  maxFutureDays: number | null;
  updatedAt?: string | null;
}

export interface FinancialControlsResponse {
  controls: FinancialControlsSettings;
  pendingApproval?: boolean;
  pendingChangeRequest?: CompanySettingsChangeRequestItem | null;
}

export interface UpdateFinancialControlsRequest {
  manualJournalFourEyesEnabled: boolean;
  contraFourEyesEnabled: boolean;
  dateWindowControlEnabled: boolean;
  maxBackdateDays: number | null;
  maxFutureDays: number | null;
}

export interface FinancialControlsMutationResponse {
  controls: FinancialControlsSettings;
  pendingApproval: boolean;
  changeRequest?: CompanySettingsChangeRequestItem;
}

export interface DayBookLine {
  lineId: string;
  lineNumber: number;
  ledgerId: string;
  ledgerCode: string | null;
  ledgerName: string;
  rootType: AccountRootType;
  debit: string;
  credit: string;
  description: string | null;
}

export interface DayBookEntry {
  journalId: string;
  voucherNumber: string;
  entryDate: string;
  sourceModule: JournalSourceModule;
  status: JournalStatus;
  narration: string;
  reference: string | null;
  totalDebit: string;
  totalCredit: string;
  createdByUserName: string | null;
  postedByUserName: string | null;
  postedAt: string | null;
  lines: DayBookLine[];
}

export interface DayBookPagination {
  page: number;
  limit: number;
  totalEntries: number;
  totalPages: number;
  hasMore: boolean;
}

export interface DayBookReport {
  companyId: string;
  currency: string;
  fromDate: string;
  toDate: string;
  sourceModule: JournalSourceModule | 'ALL';
  entries: DayBookEntry[];
  entryCount: number;
  lineCount: number;
  totalDebit: string;
  totalCredit: string;
  isBalanced: boolean;
  pagination?: DayBookPagination;
}

export interface ReceivablesAgingBuckets {
  current: string;
  days1To30: string;
  days31To60: string;
  days61To90: string;
  days90Plus: string;
}

export interface ReceivablesAgingInvoiceRow {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  daysPastDue: number;
  bucket: 'CURRENT' | '1_30' | '31_60' | '61_90' | '90_PLUS';
  status: InvoiceStatus;
  total: string;
  amountPaid: string;
  balanceDue: string;
  currency: string;
}

export interface ReceivablesAgingCustomerRow {
  customerId: string | null;
  customerCode: string | null;
  customerName: string;
  invoiceCount: number;
  totalOutstanding: string;
  unallocatedCredits: string;
  netReceivable: string;
  buckets: ReceivablesAgingBuckets;
  invoices: ReceivablesAgingInvoiceRow[];
}

export interface CustomerReceivablesAgingReport {
  companyId: string;
  currency: string;
  asOfDate: string;
  customers: ReceivablesAgingCustomerRow[];
  totals: ReceivablesAgingBuckets & {
    totalOutstanding: string;
    totalUnallocatedCredits: string;
    totalNetReceivable: string;
  };
  glReconciliation: {
    arGlBalance: string;
    subledgerNetReceivable: string;
    variance: string;
    isReconciled: boolean;
    arLedgerCount: number;
  };
}

export interface SupplierPayablesLedgerRow {
  ledgerId: string;
  code: string | null;
  name: string;
  groupName: string;
  rootType: AccountRootType;
  paymentClassification: PaymentLedgerClassification | null;
  currency: string;
  openingBalance: string;
  openingBalanceType: BalanceType;
  periodDebit: string;
  periodCredit: string;
  closingBalance: string;
  closingBalanceType: BalanceType;
  netAmount: string;
  lastActivityDate: string | null;
}

export interface SupplierPayablesReport {
  companyId: string;
  currency: string;
  asOfDate: string;
  basisDisclosure: string;
  payableLedgers: SupplierPayablesLedgerRow[];
  totalSupplierPayables: string;
  vendorAdvanceLedgers: SupplierPayablesLedgerRow[];
  totalVendorAdvances: string;
  netPayablePosition: string;
}

export interface SalesTaxSummaryInvoiceRow {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  customerName: string;
  status: InvoiceStatus;
  currency: string;
  taxableSubtotal: string;
  discountAmount: string;
  taxAmount: string;
  total: string;
}

export interface SalesTaxSummaryRateRow {
  taxRate: string;
  lineCount: number;
  taxableAmount: string;
  taxAmount: string;
  grossAmount: string;
}

export interface SalesTaxSummaryReport {
  companyId: string;
  currency: string;
  fromDate: string;
  toDate: string;
  invoiceCount: number;
  totalTaxableSales: string;
  totalDiscount: string;
  totalOutputTax: string;
  totalGrossSales: string;
  byTaxRate: SalesTaxSummaryRateRow[];
  invoices: SalesTaxSummaryInvoiceRow[];
  glReconciliation: {
    revenueGlNet: string;
    taxPayableGlNet: string;
    revenueVariance: string;
    outputTaxVariance: string;
    isRevenueReconciled: boolean;
    isOutputTaxReconciled: boolean;
  };
  basisNote: string;
}

export interface EnhancedAuditLogFilter {
  fromDate?: string;
  toDate?: string;
  action?: string;
  entity?: string;
  severity?: AuditSeverity;
  userId?: string;
  correlationId?: string;
  limit?: number;
  offset?: number;
}

export interface EnhancedAuditLogResponse {
  logs: AuditLogData[];
  totalCount: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export type FinancialIntegrityCheckStatus = 'PASS' | 'WARN' | 'FAIL';

export interface FinancialIntegrityCheckItem {
  code: string;
  title: string;
  status: FinancialIntegrityCheckStatus;
  summary: string;
  count: number;
  details: Array<Record<string, unknown>>;
}

export interface FinancialIntegrityDiagnosticsReport {
  companyId: string;
  asOfDate: string;
  generatedAt: string;
  readOnlyNotice: string;
  overallStatus: FinancialIntegrityCheckStatus;
  checks: FinancialIntegrityCheckItem[];
}

export type ReportExportFormat = 'pdf' | 'xlsx' | 'csv';

export type ReportExportType =
  | 'trial-balance'
  | 'profit-and-loss'
  | 'balance-sheet'
  | 'ledger-statement'
  | 'cash-book'
  | 'bank-book'
  | 'day-book'
  | 'receivables-aging'
  | 'supplier-payables'
  | 'sales-tax-summary'
  | 'audit-trail'
  | 'financial-integrity'
  | 'employee-statement';

export interface ReportExportQueryParams {
  format: ReportExportFormat;
  fromDate?: string;
  toDate?: string;
  asOfDate?: string;
  ledgerId?: string;
  employeeId?: string;
  sourceModule?: JournalSourceModule;
  action?: string;
  entity?: string;
  severity?: AuditSeverity;
  userId?: string;
  correlationId?: string;
}

// -----------------------------------------------------------------------------
// Phase 11D: Backup Download, Local Upload Verification & Restore DTOs
// -----------------------------------------------------------------------------

export type BackupTriggerTypeDto = 'MANUAL' | 'SCHEDULED' | 'PRE_RESTORE_SAFETY';
export type BackupRecordStatusDto = 'COMPLETED' | 'FAILED';
export type BackupEncryptionModeDto = 'PASSPHRASE' | 'SERVER_KEY';

export interface BackupHistoryItemDto {
  backupId: string;
  companyId: string;
  companyCode: string;
  fileName: string | null;
  archiveSizeBytes: number;
  archiveSha256: string | null;
  createdAt: string;
  createdByUserId: string | null;
  triggerType: BackupTriggerTypeDto;
  status: BackupRecordStatusDto;
  encryptionMode: BackupEncryptionModeDto;
  schemaVersion: string;
  migrationCount: number;
  totalRows: number;
  fileCount: number;
  totalFileBytes: number;
  pinned: boolean;
  notes?: string | null;
  lastVerifiedAt?: string | null;
  errorSummary?: string | null;
  existsOnDisk?: boolean;
}

export interface BackupListResponseDto {
  backups: BackupHistoryItemDto[];
  maxUploadBytes: number;
}

export interface CreateBackupApiResponseDto {
  backup: BackupHistoryItemDto;
}

export interface VerifyServerBackupResponseDto {
  valid: boolean;
  backupId: string;
  companyId: string;
  archiveSha256: string;
  verifiedAt: string;
  entryCount: number;
  totalUncompressedBytes: number;
  schemaVersion: string;
  migrationCount: number;
}

export interface RestorePreviewSummaryDto {
  valid: true;
  backupId: string;
  companyId: string;
  companyCode: string;
  companyName: string;
  createdAt: string;
  archiveSha256: string;
  schemaVersion: string;
  migrationCount: number;
  modelCount: number;
  totalRows: number;
  tableCounts: Record<string, number>;
  fileCount: number;
  totalFileBytes: number;
  bankSecretCount: number;
  activeSuperAdminCount: number;
  warnings: string[];
}

export interface BackupUploadVerificationResponseDto {
  valid: true;
  fileName: string;
  archiveSizeBytes: number;
  archiveSha256: string;
  preview: RestorePreviewSummaryDto;
}

export interface RestoreExecutionResponseDto {
  restoreId: string;
  mode: 'FRESH_INSTALL' | 'EXISTING_COMPANY';
  companyId: string;
  companyCode: string;
  companyName: string;
  sourceBackupId: string;
  sourceArchiveSha256: string;
  safetyBackupId: string | null;
  restoredModelCount: number;
  restoredRowCount: number;
  tableCounts: Record<string, number>;
  filesRestoredCount: number;
  filesRestoredBytes: number;
  invalidatedUserSessions: number;
  accountingVerified: boolean;
  completedAt: string;
  requiresReauthentication: boolean;
}

export interface PruneBackupsResponseDto {
  companyId: string;
  evaluatedCount: number;
  deletedBackupIds: string[];
  freedBytes: number;
  retainedCount: number;
  cleanedTempFiles: number;
}

// ============================================================================
// ONLINE EMPLOYEES & MULTI-BRANCH BIOMETRIC INTEGRATION (UI CONTRACTS)
// ============================================================================

export type BiometricProtocolType =
  | 'ZKTECO_TCP_4370'
  | 'ZKTECO_ADMS_HTTP'
  | 'ANVIZ_CROSSCHEX'
  | 'HIKVISION_ISAPI'
  | 'SUPREMA_BIOSTAR'
  | 'CUSTOM_BRIDGE_HTTPS';

export interface CompanyBranchItem {
  id: string;
  companyId: string;
  code: string;
  name: string;
  city: string;
  timezone: string;
  address: string | null;
  isHeadquarters: boolean;
  isActive: boolean;
  createdAt: string;
}

export interface MultiBranchBiometricDevice {
  id: string;
  companyId: string;
  branchId: string;
  branchName: string;
  deviceCode: string | null;
  name: string;
  manufacturer: string | null;
  model: string;
  serialNumber: string;
  protocol: BiometricProtocolType | null;
  host: string;
  port: number;
  bridgeAgentId: string;
  bridgeHost: string | null;
  connectionStatus: BiometricTerminalStatus;
  lastHeartbeatAt: string | null;
  lastSyncAt: string | null;
  firmwareVersion: string | null;
  enrolledUserCount: number;
  isActive: boolean;
  notes: string | null;
  sourceOrigin: 'LIVE_TERMINAL' | 'PREVIEW_SANDBOX';
}

export interface BranchBridgeAgentItem {
  id: string;
  companyId: string;
  branchId: string;
  branchName: string;
  agentName: string;
  hostPlatform: 'Windows Local' | 'Windows Server' | 'Linux VPS';
  endpointUrl: string;
  transportSecurity: 'HTTPS_TLS_1_3';
  status: 'ONLINE' | 'BUFFERING' | 'OFFLINE';
  offlineQueueCount: number;
  lastSyncAt: string | null;
  lastRetryAt: string | null;
  duplicatesBlockedToday: number;
  lastError: string | null;
}

export interface BranchBridgeSyncLogItem {
  id: string;
  companyId: string;
  branchId: string;
  branchName: string;
  deviceId: string;
  deviceName: string;
  eventType:
    | 'PUNCH_BATCH_SYNC'
    | 'OFFLINE_QUEUE_FLUSH'
    | 'DUPLICATE_BLOCKED'
    | 'CONNECTION_PROBE'
    | 'BRIDGE_OFFLINE';
  severity: 'INFO' | 'WARN' | 'ERROR';
  punchTimeIso: string;
  syncedAtIso: string | null;
  message: string;
  idempotencyKey: string;
  recordsSynced: number;
  duplicatesSkipped: number;
}

export interface DevicePunchHistoryItem {
  id: string;
  companyId: string;
  branchId: string;
  branchName: string;
  deviceId: string;
  deviceName: string;
  employeeId: string | null;
  employeeCode: string | null;
  employeeName: string | null;
  userEnrollmentId: string;
  punchTime: string; // Original biometric punch timestamp (UTC ISO)
  inOutMode: PunchInOutMode;
  verifyType: BiometricVerifyType;
  syncStatus: PunchSyncStatus;
  idempotencyKey: string;
  queuedOffline?: boolean;
}

export interface OnlineEmployeeItem {
  employeeId: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  photoUrl: string | null;
  phone: string | null;
  departmentName: string | null;
  designationName: string | null;
  branchId: string;
  branchName: string;
  deviceId: string;
  deviceName: string;
  deviceModel: string;
  workDate: string; // YYYY-MM-DD
  checkInTime: string; // UTC ISO of biometric check-in punch
  lastPunchTime: string; // UTC ISO
  source: 'BIOMETRIC';
  sourceOrigin: 'LIVE_API' | 'PREVIEW_SANDBOX';
}

export interface OnlineEmployeesResponse {
  companyId: string;
  timezone: string;
  workDatesEvaluated: string[];
  totalOnline: number;
  items: OnlineEmployeeItem[];
  branches: CompanyBranchItem[];
  loadedAtIso: string;
}

export interface CreateBranchRequest {
  code: string;
  name: string;
  city?: string | null;
  timezone?: string;
  address?: string | null;
  isHeadquarters?: boolean;
}

export interface UpdateBranchRequest {
  code?: string;
  name?: string;
  city?: string | null;
  timezone?: string;
  address?: string | null;
  isHeadquarters?: boolean;
  isActive?: boolean;
}

export interface MultiBranchSummaryResponse {
  companyId: string;
  timezone: string;
  reportDate: string;
  branches: CompanyBranchItem[];
  devices: MultiBranchBiometricDevice[];
  bridgeAgents: BranchBridgeAgentItem[];
  syncLogs: BranchBridgeSyncLogItem[];
  punchHistory: DevicePunchHistoryItem[];
  punchHistoryTotal?: number;
  onlineEmployees: OnlineEmployeeItem[];
  attendanceReports: BranchAttendanceReportRow[];
  loadedAtIso: string;
}

export interface BranchAttendanceReportRow {
  branchId: string;
  branchCode: string;
  branchName: string;
  reportDate: string; // YYYY-MM-DD
  totalAssignedEmployees: number;
  currentlyOnlineCount: number;
  checkedInTodayCount: number;
  checkedOutCount: number;
  lateCount: number;
  duplicatesSuppressedCount: number;
  offlineQueuedCount: number;
}







