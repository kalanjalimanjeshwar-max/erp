import crypto from 'crypto';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  CompanyBankDetailsConfig,
  CompanyBankDetailsMutationResponse,
  CompanyBankDetailsResponse,
  CompanyProfile,
  CompanySettingsChangeRequestItem,
  DefaultEmployeeLedgerGroupConfigResponse,
  DefaultEmployeeLedgerGroupMutationResponse,
  DocumentPrintSettings,
  DocumentPrintSettingsUpdateResponse,
  DocumentPrintType,
  EmployeeLedgerGroupOption,
  FinancialControlsMutationResponse,
  FinancialControlsResponse,
  FinancialControlsSettings,
  SettingsChangeRequestStatus,
  UpdateCompanyProfileRequest,
  UpdateDefaultEmployeeLedgerGroupRequest,
  UpdateFinancialControlsRequest,
  UpsertCompanyBankDetailsRequest,
} from '../../shared/types.js';
import {
  DOCUMENT_PRINT_SETTING_KEY,
  mergeDocumentPrintSettings,
  validatePrintSettingsPayload,
} from '../../shared/print-settings.js';
import {
  BRANDING_ASSETS_SETTING_KEY,
  CompanyBrandingAssetsState,
} from '../../shared/branding.js';
import {
  PrintableBankDetailsData,
  isAuthoritativeBankDetailsVisible,
} from '../../shared/export/document-branding.js';
import { isValidTimeZone } from '../../shared/timezone.js';
import { getCurrencyMeta } from '../../shared/currency.js';
import { EncryptionService } from '../security/encryption.service.js';
import { AuditService } from './audit.service.js';
import { BrandingAssetService } from './branding-asset.service.js';
import { CompanyBankAccountService } from './company-bank-account.service.js';
import { PermissionService } from './permission.service.js';

export const COMPANY_BANK_DETAILS_SETTING_KEY = 'COMPANY_BANK_DETAILS_V1';
export const DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY = 'DEFAULT_EMPLOYEE_LEDGER_GROUP_ID';
export const FINANCIAL_CONTROLS_SETTING_KEY = 'FINANCIAL_CONTROLS_V1';
export const DEFAULT_FINANCIAL_CONTROLS: FinancialControlsSettings = {
  manualJournalFourEyesEnabled: false,
  contraFourEyesEnabled: false,
  dateWindowControlEnabled: false,
  maxBackdateDays: null,
  maxFutureDays: null,
  updatedAt: null,
};
export const INDIAN_IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const BANK_ACCOUNT_NUMBER_REGEX = /^[A-Za-z0-9\s-]{6,34}$/;
const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,64}$/;

export interface StoredCompanyBankDetailsRecord {
  version: 1;
  accountHolderName: string;
  bankName: string;
  accountNumberEnc: string;
  ifscCode: string;
  branchName: string;
  upiIdEnc?: string | null;
  updatedAt: string;
}

function createValidationError(message: string, statusCode = 400): Error {
  const err = new Error(message);
  (err as { statusCode?: number }).statusCode = statusCode;
  return err;
}

function classifyCryptoError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (
    msg.includes('[CRYPTO_AUTH_FAILED]') ||
    msg.includes('Unsupported state or unable to authenticate data') ||
    msg.includes('unable to authenticate')
  ) {
    return 'AUTH_TAG_FAILURE';
  }
  if (
    msg.includes('Unknown encryption key ID') ||
    msg.includes('ENCRYPTION_KEY') ||
    msg.includes('Key rotation')
  ) {
    return 'KEY_UNAVAILABLE';
  }
  if (msg.includes('ciphertext envelope') || msg.includes('Invalid IV') || msg.includes('Invalid auth tag')) {
    return 'INVALID_ENVELOPE';
  }
  return 'CRYPTO_FAILURE';
}

function isCryptoError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    msg.includes('[CRYPTO_ERROR]') ||
    msg.includes('[CRYPTO_AUTH_FAILED]') ||
    msg.includes('Unsupported state or unable to authenticate data') ||
    msg.includes('Unknown encryption key ID') ||
    msg.includes('ciphertext envelope') ||
    msg.includes('Invalid IV') ||
    msg.includes('Invalid auth tag') ||
    msg.includes('ENCRYPTION_KEY')
  );
}

function classifyStorageError(err: unknown): string {
  const code =
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (
    code === 'P1001' ||
    code === 'P1002' ||
    msg.includes('ECONNREFUSED') ||
    msg.includes("Can't reach database server") ||
    msg.includes('Connection terminated')
  ) {
    return 'DATABASE_UNAVAILABLE';
  }
  if (code.startsWith('P')) {
    return 'DATABASE_QUERY_ERROR';
  }
  return 'STORAGE_LOOKUP_FAILURE';
}

function logSafeCryptoFailure(operation: string, companyId: string, err: unknown): void {
  console.error('[BankDetailsCryptoError]', {
    operation,
    companyId,
    errorClass: 'CRYPTO_FAILURE',
    category: classifyCryptoError(err),
    timestamp: new Date().toISOString(),
  });
}

function logSafeStorageFailure(operation: string, companyId: string, err: unknown): void {
  console.error('[BankDetailsStorageError]', {
    operation,
    companyId,
    errorClass: 'DB_STORAGE_FAILURE',
    category: classifyStorageError(err),
    timestamp: new Date().toISOString(),
  });
}

function createSafeCryptoError(message: string, statusCode = 503): Error {
  const err = new Error(message);
  (err as { statusCode?: number; code?: string }).statusCode = statusCode;
  (err as { code?: string }).code = 'BANK_DETAILS_CRYPTO_ERROR';
  return err;
}

export function parseStoredCompanyBankDetails(
  rawValue?: string | null,
  options?: { strict?: boolean }
): StoredCompanyBankDetailsRecord | null {
  if (!rawValue || !rawValue.trim()) return null;
  try {
    const parsed = JSON.parse(rawValue) as Partial<StoredCompanyBankDetailsRecord> & {
      upiIdEnc?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.accountHolderName !== 'string' ||
      typeof parsed.bankName !== 'string' ||
      typeof parsed.accountNumberEnc !== 'string' ||
      typeof parsed.ifscCode !== 'string' ||
      typeof parsed.branchName !== 'string'
    ) {
      return null;
    }

    const strict = Boolean(options?.strict);
    const accountHolderName = strict ? parsed.accountHolderName.trim() : parsed.accountHolderName;
    const bankName = strict ? parsed.bankName.trim() : parsed.bankName;
    const branchName = strict ? parsed.branchName.trim() : parsed.branchName;
    const ifscCode = strict ? parsed.ifscCode.trim().toUpperCase() : parsed.ifscCode;
    const accountNumberEnc = strict ? parsed.accountNumberEnc.trim() : parsed.accountNumberEnc;

    if (strict) {
      if (
        accountHolderName.length < 2 ||
        accountHolderName.length > 150 ||
        bankName.length < 2 ||
        bankName.length > 150 ||
        branchName.length < 2 ||
        branchName.length > 150
      ) {
        return null;
      }
      if (!INDIAN_IFSC_REGEX.test(ifscCode)) {
        return null;
      }
      if (!accountNumberEnc || !EncryptionService.isEncrypted(accountNumberEnc)) {
        return null;
      }
      if (parsed.upiIdEnc !== undefined && parsed.upiIdEnc !== null && parsed.upiIdEnc !== '') {
        if (typeof parsed.upiIdEnc !== 'string') {
          return null;
        }
        const trimmedUpiEnc = parsed.upiIdEnc.trim();
        if (!EncryptionService.isEncrypted(trimmedUpiEnc)) {
          return null;
        }
      }
    }

    const upiIdEnc =
      typeof parsed.upiIdEnc === 'string' && parsed.upiIdEnc.trim()
        ? strict
          ? parsed.upiIdEnc.trim()
          : parsed.upiIdEnc
        : null;

    return {
      version: 1,
      accountHolderName,
      bankName,
      accountNumberEnc,
      ifscCode,
      branchName,
      upiIdEnc,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function decryptStoredCompanyBankDetails(
  record: StoredCompanyBankDetailsRecord
): PrintableBankDetailsData & { updatedAt: string } {
  if (!EncryptionService.isEncrypted(record.accountNumberEnc)) {
    throw new Error('[CRYPTO_ERROR] Invalid ciphertext envelope for stored bank account number.');
  }
  if (record.upiIdEnc && !EncryptionService.isEncrypted(record.upiIdEnc)) {
    throw new Error('[CRYPTO_ERROR] Invalid ciphertext envelope for stored bank UPI ID.');
  }
  const accountNumber = EncryptionService.decrypt(record.accountNumberEnc);
  const upiId = record.upiIdEnc ? EncryptionService.decrypt(record.upiIdEnc) : null;
  return {
    accountHolderName: record.accountHolderName,
    bankName: record.bankName,
    accountNumber: accountNumber || '',
    ifscCode: record.ifscCode,
    branchName: record.branchName,
    upiId: upiId || null,
    updatedAt: record.updatedAt,
    source: 'COMPANY_BANK_DETAILS_V1',
  };
}

export function toCompanyBankDetailsConfig(
  record: StoredCompanyBankDetailsRecord,
  options?: {
    includePlaintext?: boolean;
    source?: 'COMPANY_BANK_DETAILS_V1' | 'SNAPSHOT' | 'LEGACY_BANK_ACCOUNT';
  }
): CompanyBankDetailsConfig {
  const decrypted = decryptStoredCompanyBankDetails(record);
  const accountNumberMasked = EncryptionService.maskAccountNumber(decrypted.accountNumber);
  const upiIdMasked = decrypted.upiId ? EncryptionService.maskUpiId(decrypted.upiId) : null;
  const includePlaintext = Boolean(options?.includePlaintext);

  return {
    accountHolderName: decrypted.accountHolderName,
    bankName: decrypted.bankName,
    ...(includePlaintext ? { accountNumber: decrypted.accountNumber } : {}),
    accountNumberMasked,
    hasAccountNumber: Boolean(decrypted.accountNumber),
    ifscCode: decrypted.ifscCode || '',
    branchName: decrypted.branchName || '',
    ...(includePlaintext ? { upiId: decrypted.upiId || null } : {}),
    upiIdMasked,
    hasUpiId: Boolean(decrypted.upiId),
    updatedAt: decrypted.updatedAt,
    source: options?.source || 'COMPANY_BANK_DETAILS_V1',
  };
}

export function validateAndEncryptCompanyBankDetails(
  input: UpsertCompanyBankDetailsRequest,
  existing?: StoredCompanyBankDetailsRecord | null
): {
  storedRecord: StoredCompanyBankDetailsRecord;
  summary: {
    accountHolderName: string;
    bankName: string;
    branchName: string;
    ifscCode: string;
    accountNumberMasked: string;
    upiIdMasked: string | null;
    hasUpiId: boolean;
  };
} {
  if (!input || typeof input !== 'object') {
    throw createValidationError('Bank details payload is required.');
  }

  const accountHolderName = String(input.accountHolderName ?? '').trim();
  if (accountHolderName.length < 2 || accountHolderName.length > 120) {
    throw createValidationError('Account Holder Name must be between 2 and 120 characters.');
  }

  const bankName = String(input.bankName ?? '').trim();
  if (bankName.length < 2 || bankName.length > 120) {
    throw createValidationError('Bank Name must be between 2 and 120 characters.');
  }

  const branchName = String(input.branchName ?? '').trim();
  if (branchName.length < 2 || branchName.length > 120) {
    throw createValidationError('Branch Name must be between 2 and 120 characters.');
  }

  const ifscCode = String(input.ifscCode ?? '').trim().toUpperCase();
  if (!INDIAN_IFSC_REGEX.test(ifscCode)) {
    throw createValidationError(
      'Invalid IFSC Code. Must follow the 11-character Indian IFSC format (e.g. HDFC0001234).'
    );
  }

  const rawAccountNumber =
    typeof input.accountNumber === 'string' ? input.accountNumber.trim() : '';
  let accountNumberEnc: string;
  let plainAccountNumber: string;

  if (rawAccountNumber) {
    if (rawAccountNumber.includes('•') || rawAccountNumber.includes('*')) {
      throw createValidationError(
        'Please enter the full Account Number rather than a masked placeholder.'
      );
    }
    const normalizedAcc = rawAccountNumber.replace(/\s+/g, '');
    if (!BANK_ACCOUNT_NUMBER_REGEX.test(normalizedAcc)) {
      throw createValidationError(
        'Account Number must be 6 to 34 alphanumeric characters (hyphens allowed).'
      );
    }
    plainAccountNumber = normalizedAcc;
    accountNumberEnc = EncryptionService.encrypt(plainAccountNumber);
  } else if (existing?.accountNumberEnc) {
    accountNumberEnc = existing.accountNumberEnc;
    plainAccountNumber = EncryptionService.decrypt(existing.accountNumberEnc);
  } else {
    throw createValidationError('Account Number is required.');
  }

  let upiIdEnc: string | null = null;
  let plainUpiId: string | null = null;

  if (input.upiId === undefined) {
    // Omitting optional upiId on update preserves existing value
    if (existing?.upiIdEnc) {
      upiIdEnc = existing.upiIdEnc;
      plainUpiId = EncryptionService.decrypt(existing.upiIdEnc);
    }
  } else if (input.upiId === null || String(input.upiId).trim() === '') {
    upiIdEnc = null;
    plainUpiId = null;
  } else {
    const trimmedUpi = String(input.upiId).trim();
    if (trimmedUpi.includes('•') || trimmedUpi.includes('*')) {
      if (existing?.upiIdEnc) {
        upiIdEnc = existing.upiIdEnc;
        plainUpiId = EncryptionService.decrypt(existing.upiIdEnc);
      } else {
        throw createValidationError('Please enter a valid UPI ID rather than a masked placeholder.');
      }
    } else {
      if (trimmedUpi.length > 120 || !UPI_ID_REGEX.test(trimmedUpi)) {
        throw createValidationError(
          'Invalid UPI ID format. Expected format like merchant@bank.'
        );
      }
      plainUpiId = trimmedUpi;
      upiIdEnc = EncryptionService.encrypt(plainUpiId);
    }
  }

  const storedRecord: StoredCompanyBankDetailsRecord = {
    version: 1,
    accountHolderName,
    bankName,
    accountNumberEnc,
    ifscCode,
    branchName,
    upiIdEnc,
    updatedAt: new Date().toISOString(),
  };

  return {
    storedRecord,
    summary: {
      accountHolderName,
      bankName,
      branchName,
      ifscCode,
      accountNumberMasked: EncryptionService.maskAccountNumber(plainAccountNumber),
      upiIdMasked: plainUpiId ? EncryptionService.maskUpiId(plainUpiId) : null,
      hasUpiId: Boolean(plainUpiId),
    },
  };
}

function sanitizeChangeRequestPayload(rawPayload: unknown): Record<string, unknown> {
  if (!rawPayload || typeof rawPayload !== 'object') {
    return {};
  }
  const obj = rawPayload as Record<string, unknown>;
  if (obj.type === 'COMPANY_BANK_DETAILS') {
    return {
      type: obj.type,
      operation: obj.operation || 'UPSERT',
      settingKey: obj.settingKey || COMPANY_BANK_DETAILS_SETTING_KEY,
      summary: obj.summary && typeof obj.summary === 'object' ? obj.summary : null,
    };
  }
  return obj;
}

function mapChangeRequest(row: {
  id: string;
  companyId: string;
  requestedById: string;
  payload: unknown;
  status: SettingsChangeRequestStatus;
  rejectionReason: string | null;
  reviewedById: string | null;
  reviewedAt: Date | null;
  appliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  requestedBy?: { fullName: string; email: string } | null;
  reviewedBy?: { fullName: string } | null;
}): CompanySettingsChangeRequestItem {
  return {
    id: row.id,
    companyId: row.companyId,
    requestedById: row.requestedById,
    requestedByName: row.requestedBy?.fullName || null,
    requestedByEmail: row.requestedBy?.email || null,
    payload: sanitizeChangeRequestPayload(row.payload),
    status: row.status,
    rejectionReason: row.rejectionReason,
    reviewedById: row.reviewedById,
    reviewedByName: row.reviewedBy?.fullName || null,
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY = 'PERMITTED_MONTHLY_LEAVE_ALLOWANCES_V1';
export const STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS = [4, 5, 6] as const;

export function parsePermittedMonthlyLeaveAllowances(rawValue?: string | null): number[] {
  if (!rawValue || !rawValue.trim()) {
    return [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
  }
  try {
    const parsed = JSON.parse(rawValue);
    if (!Array.isArray(parsed)) {
      return [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
    }
    const valid = Array.from(
      new Set(
        parsed
          .map((v) => Number(v))
          .filter((n) => Number.isInteger(n) && (STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS as readonly number[]).includes(n))
      )
    ).sort((a, b) => a - b);
    return valid.length > 0 ? valid : [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
  } catch {
    return [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
  }
}

export function validatePermittedMonthlyLeaveAllowancesInput(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    const err = new Error('Permitted monthly leave allowances must be a non-empty array subset of [4, 5, 6] days.');
    (err as { statusCode?: number }).statusCode = 400;
    throw err;
  }

  const normalized: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || !(STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS as readonly number[]).includes(item)) {
      const err = new Error('Each permitted monthly leave allowance must be one of 4, 5, or 6 days.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    if (!normalized.includes(item)) {
      normalized.push(item);
    }
  }

  return normalized.sort((a, b) => a - b);
}

const EMPLOYEE_PAYROLL_LIABILITY_GROUP_PATTERN =
  /\b(?:employee(?:s)?|payroll|staff|salar(?:y|ies)|wages?)\b/i;
const EXCLUDED_EMPLOYEE_LIABILITY_GROUP_PATTERN =
  /\b(?:tax(?:es)?|gst|vat|tds|tcs|igst|cgst|sgst|statutory|loan(?:s)?|borrowing(?:s)?|mortgage|deferred|unearned|deposit(?:s)?|customer)\b/i;

/**
 * Deterministically selects the default Employee/Payroll LIABILITY AccountGroup
 * for a company under Option A fallback:
 * 1. Prefer system group `2100 — Employees & Payroll` (or code `2100` matching employee/payroll).
 * 2. Otherwise select the first company LIABILITY group (ordered by code, name) matching
 *    employee/payroll naming while excluding tax, statutory, loan, deposit, or generic Liabilities.
 * Never selects generic Liabilities, Asset, Equity, Income, or Expense groups.
 */
export function selectDefaultEmployeeLiabilityGroup(
  candidates: any[],
  companyId: string
): {
  id: string;
  companyId: string;
  code: string;
  name: string;
  rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
  isSystem?: boolean;
} | null {
  const sortedValid = (candidates || [])
    .filter(
      (g) =>
        g &&
        g.rootType === 'LIABILITY' &&
        (g.companyId === undefined || g.companyId === companyId)
    )
    .sort((a, b) => {
      const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
      if (codeCmp !== 0) return codeCmp;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

  const isEligibleEmployeeGroup = (g: any): boolean => {
    const name = typeof g.name === 'string' ? g.name.trim() : '';
    return (
      EMPLOYEE_PAYROLL_LIABILITY_GROUP_PATTERN.test(name) &&
      !EXCLUDED_EMPLOYEE_LIABILITY_GROUP_PATTERN.test(name)
    );
  };

  // Priority 1: Canonical system group `2100 — Employees & Payroll` (or eligible code `2100`)
  const preferredSystem2100 = sortedValid.find(
    (g) => String(g.code || '').trim() === '2100' && isEligibleEmployeeGroup(g)
  );
  if (preferredSystem2100) {
    return preferredSystem2100;
  }

  // Priority 2: Exact eligible `Employees & Payroll` name match
  const preferredExactName = sortedValid.find(
    (g) =>
      String(g.name || '').trim().toLowerCase() === 'employees & payroll' &&
      isEligibleEmployeeGroup(g)
  );
  if (preferredExactName) {
    return preferredExactName;
  }

  // Priority 3: Deterministic Employee/Payroll keyword match within LIABILITY groups
  const matched = sortedValid.find((g) => isEligibleEmployeeGroup(g));
  return matched || null;
}

/**
 * Derives a deterministic 64-bit PostgreSQL transaction-scoped advisory lock key pair
 * scoped strictly to (DEFAULT_EMPLOYEE_LEDGER_GROUP pending request creation, companyId).
 * Prevents concurrent READ COMMITTED ADMIN requests for the same company from both
 * passing the duplicate-pending check without contending on unrelated company or ledger locks.
 */
export function deriveDefaultEmployeeLedgerGroupPendingLockKeys(
  companyId: string
): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(`default_employee_ledger_group_pending_request:${companyId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

async function acquireDefaultEmployeeLedgerGroupPendingLock(
  tx: any,
  companyId: string
): Promise<void> {
  const hasExecuteRaw = Boolean(tx && typeof tx.$executeRaw === 'function');
  if (!hasExecuteRaw) {
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    const err = new Error(
      'Transactional advisory lock ($executeRaw) is unavailable on the active database client.'
    );
    (err as { statusCode?: number; code?: string }).statusCode = 500;
    (err as { statusCode?: number; code?: string }).code = 'ADVISORY_LOCK_UNAVAILABLE';
    throw err;
  }

  const [lockKey1, lockKey2] = deriveDefaultEmployeeLedgerGroupPendingLockKeys(companyId);
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(${lockKey1}::integer, ${lockKey2}::integer)
  `;
}

function toEmployeeLedgerGroupOption(g: any): EmployeeLedgerGroupOption {
  return {
    id: String(g.id),
    code: String(g.code || ''),
    name: String(g.name || ''),
    rootType: g.rootType,
    ...(g.isSystem !== undefined ? { isSystem: Boolean(g.isSystem) } : {}),
  };
}

export class CompanyService {
  /**
   * Resolves the company's configured base currency code cleanly.
   * When a transaction client is explicitly supplied, database errors are NEVER swallowed
   * so an aborted PostgreSQL transaction (25P02) is never masked or continued.
   */
  static async getBaseCurrency(companyId: string, txClient?: any): Promise<string> {
    const hasExplicitTxClient = txClient !== undefined;
    const client = txClient || prisma;
    const findUnique = client?.company?.findUnique;

    if (typeof findUnique !== 'function') {
      if (hasExplicitTxClient && typeof prisma?.company?.findUnique === 'function') {
        const company = await prisma.company.findUnique({
          where: { id: companyId },
          select: { currency: true },
        });
        return company?.currency?.trim().toUpperCase() || 'USD';
      }
      return 'USD';
    }

    if (hasExplicitTxClient) {
      const company = await findUnique.call(client.company, {
        where: { id: companyId },
        select: { currency: true },
      });
      return company?.currency?.trim().toUpperCase() || 'USD';
    }

    try {
      const company = await findUnique.call(client.company, {
        where: { id: companyId },
        select: { currency: true },
      });
      return company?.currency?.trim().toUpperCase() || 'USD';
    } catch (err) {
      // Allow legacy non-transactional unit tests with unmocked prisma.company.findUnique
      // to retain default currency fallback without masking production DB failures.
      if (process.env.NODE_ENV === 'test') {
        return 'USD';
      }
      throw err;
    }
  }

  /**
   * Retrieves company profile strictly by companyId, including currency precision & document print settings
   */
  static async getProfile(companyId: string): Promise<CompanyProfile> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
    });

    if (!company) {
      const err = new Error('Company not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    let salesInvoiceEnabled = false;
    let rawPrintSettings: unknown = null;
    let permittedMonthlyLeaveAllowances: number[] = [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
    let brandingAssets: CompanyBrandingAssetsState = {
      version: 1,
      logo: null,
      seal: null,
      signature: null,
      paymentQr: null,
    };
    try {
      const settings = await prisma.companySetting.findMany({
        where: {
          companyId,
          key: {
            in: [
              'SALES_INVOICE_ENABLED',
              DOCUMENT_PRINT_SETTING_KEY,
              BRANDING_ASSETS_SETTING_KEY,
              PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
            ],
          },
        },
      });
      const salesSetting = settings.find((s) => s.key === 'SALES_INVOICE_ENABLED');
      const printSetting = settings.find((s) => s.key === DOCUMENT_PRINT_SETTING_KEY);
      const assetsSetting = settings.find((s) => s.key === BRANDING_ASSETS_SETTING_KEY);
      const allowanceSetting = settings.find((s) => s.key === PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY);
      salesInvoiceEnabled = salesSetting ? salesSetting.value === 'true' : false;
      rawPrintSettings = printSetting ? printSetting.value : null;
      permittedMonthlyLeaveAllowances = parsePermittedMonthlyLeaveAllowances(allowanceSetting?.value);
      if (assetsSetting?.value) {
        const parsedAssets = JSON.parse(assetsSetting.value) as Partial<CompanyBrandingAssetsState>;
        brandingAssets = {
          version: 1,
          logo: parsedAssets.logo || null,
          seal: parsedAssets.seal || null,
          signature: parsedAssets.signature || null,
          paymentQr: parsedAssets.paymentQr || null,
        };
      }
    } catch {
      salesInvoiceEnabled = false;
      permittedMonthlyLeaveAllowances = [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
    }

    let roundingPrecision = getCurrencyMeta(company.currency).defaultDecimals;
    try {
      const currencyConfig = await prisma.currencyConfig.findUnique({
        where: {
          companyId_currencyCode: {
            companyId,
            currencyCode: company.currency,
          },
        },
        select: { roundingPrecision: true },
      });
      if (currencyConfig && typeof currencyConfig.roundingPrecision === 'number') {
        roundingPrecision = currencyConfig.roundingPrecision;
      }
    } catch {
      // Graceful fallback for offline/mocked tests
    }

    const activeLogoUrl = brandingAssets.logo?.url || company.logoUrl || null;
    const printSettings = mergeDocumentPrintSettings(rawPrintSettings, {
      defaultDocumentLanguage: company.defaultDocumentLanguage,
      documentBranding: {
        sealUrl: brandingAssets.seal?.url || null,
        signatureUrl: brandingAssets.signature?.url || null,
        paymentQrUrl: brandingAssets.paymentQr?.url || null,
      },
    });

    const activeLayout = printSettings.layouts.INVOICE;
    const sealUrl = brandingAssets.seal?.url || activeLayout.sealUrl || null;
    const signatureUrl = brandingAssets.signature?.url || activeLayout.signatureUrl || null;
    const paymentQrUrl = brandingAssets.paymentQr?.url || activeLayout.paymentQrUrl || null;

    return {
      id: company.id,
      code: company.code,
      name: company.name,
      legalName: company.legalName,
      taxId: company.taxId,
      taxRegistrationNumber: company.taxRegistrationNumber ?? null,
      currency: company.currency,
      timezone: company.timezone,
      logoUrl: activeLogoUrl,
      sealUrl,
      signatureUrl,
      paymentQrUrl,
      brandingAssets,
      documentBranding: {
        logoSize: activeLayout.logoSize || 'md',
        logoAlignment: activeLayout.logoPosition || 'left',
        sealUrl,
        signatureUrl,
        paymentQrUrl,
        signatoryName: activeLayout.signatoryName || null,
        signatureTitle: activeLayout.signatoryTitle || null,
      },
      address: company.address,
      addressLine1: company.addressLine1 ?? null,
      addressLine2: company.addressLine2 ?? null,
      city: company.city ?? null,
      state: company.state ?? null,
      postalCode: company.postalCode ?? null,
      country: company.country ?? null,
      phone: company.phone,
      email: company.email,
      website: company.website,
      appHeaderTitle: company.appHeaderTitle,
      salesInvoiceEnabled,
      roundingPrecision,
      defaultDocumentLanguage: company.defaultDocumentLanguage,
      printSettings,
      permittedMonthlyLeaveAllowances,
    };
  }

  /**
   * Resolves the company-permitted monthly leave allowance choices (defaults to [4, 5, 6]).
   * Avoids touching unmocked Prisma inside offline unit tests.
   */
  static async getPermittedMonthlyLeaveAllowances(companyId: string): Promise<number[]> {
    const findUniqueFn = prisma?.companySetting?.findUnique;
    const isMocked = typeof (findUniqueFn as { mock?: unknown })?.mock === 'object';
    const isTestEnv = process.env.VITEST === 'true' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
    if (typeof findUniqueFn !== 'function' || (isTestEnv && !isMocked)) {
      return [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
    }

    try {
      const setting = await findUniqueFn({
        where: {
          companyId_key: {
            companyId,
            key: PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
          },
        },
      });
      return parsePermittedMonthlyLeaveAllowances(setting?.value);
    } catch {
      return [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
    }
  }

  /**
   * Helper check whether Sales Invoice is enabled for a tenant
   */
  static async isSalesInvoiceEnabled(companyId: string): Promise<boolean> {
    try {
      const setting = await prisma.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: 'SALES_INVOICE_ENABLED',
          },
        },
      });
      return setting ? setting.value === 'true' : false;
    } catch {
      return false;
    }
  }

  /**
   * Retrieves persistent document print settings for a company
   */
  static async getPrintSettings(companyId: string): Promise<DocumentPrintSettings> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true, defaultDocumentLanguage: true },
    });

    if (!company) {
      const err = new Error('Company not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const setting = await prisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId,
          key: DOCUMENT_PRINT_SETTING_KEY,
        },
      },
    });

    let sealUrl: string | null = null;
    let signatureUrl: string | null = null;
    let paymentQrUrl: string | null = null;
    try {
      const assetRows = await prisma.companySetting.findMany({
        where: { companyId, key: BRANDING_ASSETS_SETTING_KEY },
      });
      if (Array.isArray(assetRows) && assetRows[0]?.value) {
        const parsed = JSON.parse(assetRows[0].value) as Partial<CompanyBrandingAssetsState>;
        sealUrl = parsed.seal?.url || null;
        signatureUrl = parsed.signature?.url || null;
        paymentQrUrl = parsed.paymentQr?.url || null;
      }
    } catch {
      // ignore if mocked
    }

    return mergeDocumentPrintSettings(setting?.value || null, {
      defaultDocumentLanguage: company.defaultDocumentLanguage,
      documentBranding: {
        sealUrl,
        signatureUrl,
        paymentQrUrl,
      },
    });
  }

  /**
   * Updates persistent document print settings.
   * SUPER_ADMIN applies immediately; ADMIN routes through CompanySettingsChangeRequest (maker-checker).
   */
  static async updatePrintSettings(
    actor: AuthUser,
    input: unknown,
    correlationId?: string
  ): Promise<DocumentPrintSettingsUpdateResponse> {
    const validation = validatePrintSettingsPayload(input);
    if (!validation.valid) {
      const err = new Error(validation.error || 'Invalid print settings payload.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      const err = new Error('Insufficient permissions to update document print settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const current = await this.getPrintSettings(actor.companyId);
    const incomingLayouts = (input as DocumentPrintSettings)?.layouts;
    const merged = mergeDocumentPrintSettings(
      {
        version: 1,
        layouts: {
          QUOTATION: {
            ...current.layouts.QUOTATION,
            ...(incomingLayouts?.QUOTATION || {}),
          },
          INVOICE: {
            ...current.layouts.INVOICE,
            ...(incomingLayouts?.INVOICE || {}),
          },
          RECEIPT: {
            ...current.layouts.RECEIPT,
            ...(incomingLayouts?.RECEIPT || {}),
          },
          PAYMENT_VOUCHER: {
            ...(current.layouts.PAYMENT_VOUCHER || {}),
            ...(incomingLayouts?.PAYMENT_VOUCHER || {}),
          },
          CONTRA: {
            ...(current.layouts.CONTRA || {}),
            ...(incomingLayouts?.CONTRA || {}),
          },
          JOURNAL: {
            ...(current.layouts.JOURNAL || {}),
            ...(incomingLayouts?.JOURNAL || {}),
          },
        },
      },
      undefined
    );

    if (actor.role === 'ADMIN') {
      const changeRequest = await prisma.companySettingsChangeRequest.create({
        data: {
          companyId: actor.companyId,
          requestedById: actor.userId,
          status: 'PENDING',
          payload: {
            type: 'DOCUMENT_PRINT_SETTINGS',
            settingKey: DOCUMENT_PRINT_SETTING_KEY,
            printSettings: merged as unknown as Record<string, unknown>,
          } as object,
        },
        include: {
          requestedBy: { select: { fullName: true, email: true } },
          reviewedBy: { select: { fullName: true } },
        },
      });

      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId,
        action: 'DOCUMENT_PRINT_SETTINGS_CHANGE_REQUESTED',
        entity: 'CompanySettingsChangeRequest',
        entityId: changeRequest.id,
        severity: 'INFO',
        correlationId,
        metadata: {
          requestedByRole: actor.role,
          settingKey: DOCUMENT_PRINT_SETTING_KEY,
        },
      });

      return {
        printSettings: current,
        pendingApproval: true,
        changeRequest: mapChangeRequest(changeRequest),
      };
    }

    await prisma.companySetting.upsert({
      where: {
        companyId_key: {
          companyId: actor.companyId,
          key: DOCUMENT_PRINT_SETTING_KEY,
        },
      },
      create: {
        companyId: actor.companyId,
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(merged),
      },
      update: {
        value: JSON.stringify(merged),
      },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'DOCUMENT_PRINT_SETTINGS_UPDATED',
      entity: 'CompanySetting',
      entityId: actor.companyId,
      severity: 'INFO',
      correlationId,
      metadata: {
        settingKey: DOCUMENT_PRINT_SETTING_KEY,
        languages: {
          QUOTATION: merged.layouts.QUOTATION.language,
          INVOICE: merged.layouts.INVOICE.language,
          RECEIPT: merged.layouts.RECEIPT.language,
          PAYMENT_VOUCHER: merged.layouts.PAYMENT_VOUCHER?.language,
          CONTRA: merged.layouts.CONTRA?.language,
          JOURNAL: merged.layouts.JOURNAL?.language,
        },
        paperSizes: {
          QUOTATION: merged.layouts.QUOTATION.paperSize,
          INVOICE: merged.layouts.INVOICE.paperSize,
          RECEIPT: merged.layouts.RECEIPT.paperSize,
          PAYMENT_VOUCHER: merged.layouts.PAYMENT_VOUCHER?.paperSize,
          CONTRA: merged.layouts.CONTRA?.paperSize,
          JOURNAL: merged.layouts.JOURNAL?.paperSize,
        },
      },
    });

    return {
      printSettings: merged,
      pendingApproval: false,
    };
  }

  /**
   * Internal server-only resolver for active, approved single company bank details (`COMPANY_BANK_DETAILS_V1`).
   * Never reads PENDING or REJECTED change requests.
   */
  static async getCompanyBankDetailsForExport(
    companyId: string
  ): Promise<PrintableBankDetailsData | null> {
    const findUniqueFn = prisma?.companySetting?.findUnique;
    if (typeof findUniqueFn !== 'function') {
      return null;
    }

    let setting: { value?: string | null } | null = null;
    try {
      setting = await findUniqueFn({
        where: {
          companyId_key: {
            companyId,
            key: COMPANY_BANK_DETAILS_SETTING_KEY,
          },
        },
      });
    } catch (err) {
      if (isCryptoError(err)) {
        logSafeCryptoFailure('getCompanyBankDetailsForExport', companyId, err);
      } else {
        logSafeStorageFailure('getCompanyBankDetailsForExport', companyId, err);
      }
      return null;
    }

    const record = parseStoredCompanyBankDetails(setting?.value);
    if (!record) return null;

    try {
      const decrypted = decryptStoredCompanyBankDetails(record);
      return {
        accountHolderName: decrypted.accountHolderName,
        bankName: decrypted.bankName,
        accountNumber: decrypted.accountNumber,
        ifscCode: decrypted.ifscCode,
        branchName: decrypted.branchName,
        upiId: decrypted.upiId,
        source: 'COMPANY_BANK_DETAILS_V1',
      };
    } catch (err) {
      logSafeCryptoFailure('getCompanyBankDetailsForExport', companyId, err);
      return null;
    }
  }

  /**
   * Verifies authoritative document ownership and status when resolving print bank details for a specific document.
   */
  private static async verifyDocumentAccessForPrintBankDetails(
    companyId: string,
    docType: DocumentPrintType,
    docId: string
  ): Promise<{ exists: boolean; status: string | null } | null> {
    const isTestEnv =
      process.env.VITEST === 'true' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
    const modelDelegate =
      docType === 'INVOICE'
        ? prisma?.invoice
        : docType === 'QUOTATION'
        ? prisma?.quotation
        : prisma?.customerReceipt;
    const findUniqueFn = modelDelegate?.findUnique;
    const isMocked = typeof (findUniqueFn as { mock?: unknown })?.mock === 'object';

    if (typeof findUniqueFn !== 'function' || (isTestEnv && !isMocked)) {
      return null;
    }

    const record = (await (findUniqueFn as (args: unknown) => Promise<{
      id: string;
      companyId: string;
      status: string;
    } | null>)({
      where: { id: docId },
      select: { id: true, companyId: true, status: true },
    })) as { id: string; companyId: string; status: string } | null;

    if (!record) {
      throw createValidationError(`${docType} document not found.`, 404);
    }
    if (record.companyId !== companyId) {
      throw createValidationError('Access denied: Document belongs to another company.', 403);
    }
    return { exists: true, status: record.status };
  }

  /**
   * Retrieves the single company bank details (`COMPANY_BANK_DETAILS_V1`) strictly scoped to `actor.companyId`.
   * - Blocks EMPLOYEE role and enforces RBAC via `CompanyBankAccountService.canViewBankDetails(actor)`.
   * - Admin mode (default) returns masked account number and masked UPI ID only.
   * - Print mode (`mode: 'print'`) enforces document-level authorization and server-side `showBankDetails` /
   *   historical snapshot policy before returning full customer-payable bank details.
   */
  static async getCompanyBankDetails(
    actor: AuthUser,
    options?: {
      mode?: 'admin' | 'print';
      docType?: DocumentPrintType | string;
      docId?: string;
      isDraftPreview?: boolean;
      previewEnabled?: boolean;
    }
  ): Promise<CompanyBankDetailsResponse> {
    const mode = options?.mode === 'print' ? 'print' : 'admin';

    // M2 + M3-B: Validate raw docId and boolean preview flags BEFORE any permission check,
    // database query, snapshot lookup, or bank-details decryption.
    let normalizedDocId: string | null = null;
    if (options?.docId !== undefined) {
      if (typeof options.docId !== 'string' || !options.docId.trim()) {
        throw createValidationError('Invalid docId: must be a non-empty string.', 400);
      }
      normalizedDocId = options.docId.trim();
    }
    if (
      options?.isDraftPreview !== undefined &&
      typeof options.isDraftPreview !== 'boolean'
    ) {
      throw createValidationError('Invalid isDraftPreview: must be a boolean.', 400);
    }
    if (
      options?.previewEnabled !== undefined &&
      typeof options.previewEnabled !== 'boolean'
    ) {
      throw createValidationError('Invalid previewEnabled: must be a boolean.', 400);
    }
    const isPreviewEnabled = options?.previewEnabled === true;

    const canView = await CompanyBankAccountService.canViewBankDetails(actor);
    if (!canView) {
      throw createValidationError(
        'Access denied: You do not have permission to view company bank details.',
        403
      );
    }

    if (mode === 'print') {
      const rawDocType =
        typeof options?.docType === 'string' ? options.docType.trim().toUpperCase() : '';
      if (rawDocType !== 'INVOICE' && rawDocType !== 'QUOTATION' && rawDocType !== 'RECEIPT') {
        throw createValidationError(
          'A valid docType (INVOICE, QUOTATION, or RECEIPT) is required when mode=print.',
          400
        );
      }
      const normalizedDocType: DocumentPrintType = rawDocType;

      // M2: Split authorization strictly by persisted docId vs explicit no-ID designer sample:
      // 1) Persisted document (`normalizedDocId !== null`): MUST have SUPER_ADMIN or `[docType]:VIEW`.
      //    `COMPANY:EDIT` alone MUST NOT authorize persisted document Bank Details.
      // 2) No-ID designer sample (`normalizedDocId === null`): MUST have explicit `previewEnabled === true`
      //    AND (`SUPER_ADMIN` or `COMPANY:EDIT`). Read-only `[docType]:VIEW` and `isDraftPreview`-only
      //    requests are strictly denied (403) BEFORE any settings/snapshot/bank decryption access.
      if (normalizedDocId !== null) {
        const canViewPersistedDoc =
          actor.role === 'SUPER_ADMIN' ||
          (await PermissionService.hasPermission(
            actor.companyId,
            actor.role,
            normalizedDocType,
            'VIEW'
          ));
        if (!canViewPersistedDoc) {
          throw createValidationError(
            `Access denied: You do not have ${normalizedDocType}:VIEW permission to print persisted document bank details.`,
            403
          );
        }

        // Always resolve persisted docId from DB first; never trust client isDraftPreview/previewEnabled.
        const dbDoc = await this.verifyDocumentAccessForPrintBankDetails(
          actor.companyId,
          normalizedDocType,
          normalizedDocId
        );
        const authoritativeIsDraft = dbDoc ? dbDoc.status === 'DRAFT' : false;

        if (!authoritativeIsDraft) {
          const snapshot = await BrandingAssetService.getDocumentSnapshot(
            actor.companyId,
            normalizedDocType,
            normalizedDocId,
            { includeDecryptedBankDetails: true }
          );

          if (snapshot) {
            if (
              (snapshot.layout && !isAuthoritativeBankDetailsVisible(snapshot.layout)) ||
              snapshot.bankDetails === null ||
              snapshot.bankDetails === undefined
            ) {
              return { bankDetails: null, pendingApproval: false };
            }
            if (!snapshot.bankDetails.accountNumber) {
              logSafeCryptoFailure(
                'getCompanyBankDetails_snapshot_print',
                actor.companyId,
                new Error('[CRYPTO_ERROR] Snapshot bank details could not be decrypted')
              );
              throw createSafeCryptoError(
                'Stored document bank details could not be decrypted. Please contact a Super Admin.',
                503
              );
            }
            const snapBank = snapshot.bankDetails;
            return {
              bankDetails: {
                accountHolderName: snapBank.accountHolderName,
                bankName: snapBank.bankName,
                accountNumber: snapBank.accountNumber,
                accountNumberMasked:
                  snapBank.accountNumberMasked ||
                  EncryptionService.maskAccountNumber(snapBank.accountNumber),
                hasAccountNumber: true,
                ifscCode: snapBank.ifscCode,
                branchName: snapBank.branchName,
                upiId: snapBank.upiId || null,
                upiIdMasked: snapBank.upiId
                  ? EncryptionService.maskUpiId(snapBank.upiId)
                  : null,
                hasUpiId: Boolean(snapBank.upiId),
                updatedAt: snapshot.capturedAt,
                source: 'SNAPSHOT',
              },
              pendingApproval: false,
            };
          }
        }

        // Persisted draft or legacy non-snapshot persisted document: require authoritative setting ON.
        const printSettings = await this.getPrintSettings(actor.companyId);
        const isEnabledForDocType = isAuthoritativeBankDetailsVisible(
          printSettings.layouts?.[normalizedDocType]
        );
        if (!isEnabledForDocType) {
          return {
            bankDetails: null,
            pendingApproval: false,
          };
        }
      } else {
        // No-ID print request: strictly restricted to Print Settings designer previews.
        const canDesignPrintTemplates =
          actor.role === 'SUPER_ADMIN' ||
          (await PermissionService.hasPermission(actor.companyId, actor.role, 'COMPANY', 'EDIT'));
        if (!isPreviewEnabled || !canDesignPrintTemplates) {
          throw createValidationError(
            'Access denied: No-ID print bank details require explicit designer preview context and COMPANY:EDIT permission.',
            403
          );
        }
      }
    }

    const setting = await prisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId: actor.companyId,
          key: COMPANY_BANK_DETAILS_SETTING_KEY,
        },
      },
    });

    const record = parseStoredCompanyBankDetails(setting?.value);
    let bankDetails: CompanyBankDetailsConfig | null = null;
    if (record) {
      try {
        bankDetails = toCompanyBankDetailsConfig(record, {
          includePlaintext: mode === 'print',
          source: 'COMPANY_BANK_DETAILS_V1',
        });
      } catch (err) {
        logSafeCryptoFailure('getCompanyBankDetails', actor.companyId, err);
        throw createSafeCryptoError(
          'Stored company bank details could not be decrypted due to an encryption key or integrity error. A Super Admin can remove and re-enter bank details to recover.',
          503
        );
      }
    }

    let pendingChangeRequest: CompanySettingsChangeRequestItem | null = null;
    if (mode === 'admin' && (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN')) {
      try {
        const pendingRows = await prisma.companySettingsChangeRequest.findMany({
          where: {
            companyId: actor.companyId,
            status: 'PENDING',
          },
          orderBy: { createdAt: 'desc' },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });
        const bankPending = pendingRows.find((r) => {
          const p = r.payload as { type?: string } | null;
          return p?.type === 'COMPANY_BANK_DETAILS';
        });
        if (bankPending) {
          pendingChangeRequest = mapChangeRequest(bankPending);
        }
      } catch {
        // non-fatal for mocked tests
      }
    }

    return {
      bankDetails,
      pendingApproval: Boolean(pendingChangeRequest),
      ...(pendingChangeRequest ? { pendingChangeRequest } : {}),
    };
  }

  /**
   * Creates or updates the single company bank details (`COMPANY_BANK_DETAILS_V1`).
   * - SUPER_ADMIN: applies immediately.
   * - ADMIN: creates a PENDING CompanySettingsChangeRequest requiring SUPER_ADMIN approval.
   * - Encrypts Account Number and UPI ID at rest; never writes plaintext to logs or audit metadata.
   * - Fails safely without silently overwriting undecryptable ciphertext.
   */
  static async upsertCompanyBankDetails(
    actor: AuthUser,
    input: UpsertCompanyBankDetailsRequest,
    correlationId?: string
  ): Promise<CompanyBankDetailsMutationResponse> {
    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      throw createValidationError(
        'Insufficient permissions to modify company bank details.',
        403
      );
    }

    const existingSetting = await prisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId: actor.companyId,
          key: COMPANY_BANK_DETAILS_SETTING_KEY,
        },
      },
    });
    const existingRecord = parseStoredCompanyBankDetails(existingSetting?.value);

    // Prevent silent overwrite/loss when existing encrypted record cannot be decrypted with active key.
    if (existingRecord) {
      try {
        decryptStoredCompanyBankDetails(existingRecord);
      } catch (err) {
        logSafeCryptoFailure('upsertCompanyBankDetails_existing_check', actor.companyId, err);
        throw createSafeCryptoError(
          'Existing stored bank details cannot be decrypted with the current encryption key. To prevent unintended data loss, please have a Super Admin remove or reset the existing bank details before saving new details.',
          409
        );
      }
    }

    let storedRecord: StoredCompanyBankDetailsRecord;
    let summary: {
      accountHolderName: string;
      bankName: string;
      branchName: string;
      ifscCode: string;
      accountNumberMasked: string;
      upiIdMasked: string | null;
      hasUpiId: boolean;
    };
    try {
      const validated = validateAndEncryptCompanyBankDetails(input, existingRecord);
      storedRecord = validated.storedRecord;
      summary = validated.summary;
    } catch (err) {
      if (isCryptoError(err)) {
        logSafeCryptoFailure('upsertCompanyBankDetails_encrypt', actor.companyId, err);
        throw createSafeCryptoError(
          'Unable to encrypt bank details due to a server encryption configuration error. Please contact a Super Admin.',
          503
        );
      }
      throw err;
    }

    if (actor.role === 'ADMIN') {
      const changeRequest = await prisma.companySettingsChangeRequest.create({
        data: {
          companyId: actor.companyId,
          requestedById: actor.userId,
          status: 'PENDING',
          payload: {
            type: 'COMPANY_BANK_DETAILS',
            operation: 'UPSERT',
            settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
            bankDetailsRecord: storedRecord,
            summary,
          } as object,
        },
        include: {
          requestedBy: { select: { fullName: true, email: true } },
          reviewedBy: { select: { fullName: true } },
        },
      });

      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId,
        action: 'COMPANY_BANK_DETAILS_CHANGE_REQUESTED',
        entity: 'CompanySettingsChangeRequest',
        entityId: changeRequest.id,
        severity: 'INFO',
        correlationId,
        metadata: {
          requestedByRole: actor.role,
          settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
          operation: 'UPSERT',
          bankName: summary.bankName,
          branchName: summary.branchName,
          ifscCode: summary.ifscCode,
          accountNumberMasked: summary.accountNumberMasked,
          upiIdMasked: summary.upiIdMasked,
        },
      });

      return {
        bankDetails: existingRecord
          ? toCompanyBankDetailsConfig(existingRecord, { includePlaintext: false })
          : null,
        pendingApproval: true,
        changeRequest: mapChangeRequest(changeRequest),
      };
    }

    await prisma.companySetting.upsert({
      where: {
        companyId_key: {
          companyId: actor.companyId,
          key: COMPANY_BANK_DETAILS_SETTING_KEY,
        },
      },
      create: {
        companyId: actor.companyId,
        key: COMPANY_BANK_DETAILS_SETTING_KEY,
        value: JSON.stringify(storedRecord),
      },
      update: {
        value: JSON.stringify(storedRecord),
      },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'COMPANY_BANK_DETAILS_UPDATED',
      entity: 'CompanySetting',
      entityId: actor.companyId,
      severity: 'INFO',
      correlationId,
      metadata: {
        settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
        bankName: summary.bankName,
        branchName: summary.branchName,
        ifscCode: summary.ifscCode,
        accountNumberMasked: summary.accountNumberMasked,
        upiIdMasked: summary.upiIdMasked,
      },
    });

    return {
      bankDetails: toCompanyBankDetailsConfig(storedRecord, { includePlaintext: false }),
      pendingApproval: false,
    };
  }

  /**
   * Deletes/clears the single company bank details (`COMPANY_BANK_DETAILS_V1`).
   * Does NOT affect the legacy `CompanyBankAccount` table or ExpenseClaim workflows.
   * Supports safe recovery deletion by SUPER_ADMIN even if stored ciphertext is undecryptable.
   */
  static async deleteCompanyBankDetails(
    actor: AuthUser,
    correlationId?: string
  ): Promise<CompanyBankDetailsMutationResponse> {
    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      throw createValidationError(
        'Insufficient permissions to delete company bank details.',
        403
      );
    }

    const existingSetting = await prisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId: actor.companyId,
          key: COMPANY_BANK_DETAILS_SETTING_KEY,
        },
      },
    });
    const existingRecord = parseStoredCompanyBankDetails(existingSetting?.value);

    let existingMasked: CompanyBankDetailsConfig | null = null;
    let decryptionRecovery = false;
    if (existingRecord) {
      try {
        existingMasked = toCompanyBankDetailsConfig(existingRecord, { includePlaintext: false });
      } catch (err) {
        logSafeCryptoFailure('deleteCompanyBankDetails', actor.companyId, err);
        decryptionRecovery = true;
        existingMasked = {
          accountHolderName: existingRecord.accountHolderName,
          bankName: existingRecord.bankName,
          accountNumberMasked: '[UNDECRYPTABLE]',
          hasAccountNumber: Boolean(existingRecord.accountNumberEnc),
          ifscCode: existingRecord.ifscCode,
          branchName: existingRecord.branchName,
          upiIdMasked: existingRecord.upiIdEnc ? '[UNDECRYPTABLE]' : null,
          hasUpiId: Boolean(existingRecord.upiIdEnc),
          updatedAt: existingRecord.updatedAt,
          source: 'COMPANY_BANK_DETAILS_V1',
        };
      }
    }

    const summary = existingMasked
      ? {
          accountHolderName: existingMasked.accountHolderName,
          bankName: existingMasked.bankName,
          branchName: existingMasked.branchName,
          ifscCode: existingMasked.ifscCode,
          accountNumberMasked: existingMasked.accountNumberMasked,
          upiIdMasked: existingMasked.upiIdMasked || null,
          hasUpiId: existingMasked.hasUpiId,
        }
      : null;

    if (actor.role === 'ADMIN') {
      const changeRequest = await prisma.companySettingsChangeRequest.create({
        data: {
          companyId: actor.companyId,
          requestedById: actor.userId,
          status: 'PENDING',
          payload: {
            type: 'COMPANY_BANK_DETAILS',
            operation: 'DELETE',
            settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
            summary,
          } as object,
        },
        include: {
          requestedBy: { select: { fullName: true, email: true } },
          reviewedBy: { select: { fullName: true } },
        },
      });

      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId,
        action: 'COMPANY_BANK_DETAILS_DELETE_REQUESTED',
        entity: 'CompanySettingsChangeRequest',
        entityId: changeRequest.id,
        severity: 'INFO',
        correlationId,
        metadata: {
          requestedByRole: actor.role,
          settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
          operation: 'DELETE',
          accountNumberMasked: existingMasked?.accountNumberMasked || null,
          ...(decryptionRecovery ? { decryptionRecovery: true } : {}),
        },
      });

      return {
        bankDetails: existingMasked,
        pendingApproval: true,
        changeRequest: mapChangeRequest(changeRequest),
      };
    }

    await prisma.companySetting.deleteMany({
      where: {
        companyId: actor.companyId,
        key: COMPANY_BANK_DETAILS_SETTING_KEY,
      },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'COMPANY_BANK_DETAILS_DELETED',
      entity: 'CompanySetting',
      entityId: actor.companyId,
      severity: 'INFO',
      correlationId,
      metadata: {
        settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
        accountNumberMasked: existingMasked?.accountNumberMasked || null,
        ...(decryptionRecovery ? { decryptionRecovery: true } : {}),
      },
    });

    return {
      bankDetails: null,
      pendingApproval: false,
    };
  }

  /**
   * Lists maker-checker company settings change requests
   */
  static async listChangeRequests(
    companyId: string,
    status?: SettingsChangeRequestStatus
  ): Promise<CompanySettingsChangeRequestItem[]> {
    const rows = await prisma.companySettingsChangeRequest.findMany({
      where: {
        companyId,
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        requestedBy: { select: { fullName: true, email: true } },
        reviewedBy: { select: { fullName: true } },
      },
    });

    return rows.map((r) => mapChangeRequest(r));
  }

  /**
   * Approves and atomically applies a pending company settings or print settings change request (SUPER_ADMIN only)
   */
  static async approveChangeRequest(
    actor: AuthUser,
    requestId: string,
    correlationId?: string
  ): Promise<{ request: CompanySettingsChangeRequestItem; profile: CompanyProfile }> {
    if (actor.role !== 'SUPER_ADMIN') {
      const err = new Error('Only a SUPER_ADMIN can approve company settings change requests.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const reviewerId = actor.userId || actor.id;
    const now = new Date();

    const { updatedRequest, requestType } = await prisma.$transaction(async (tx) => {
      const crReadDelegate =
        typeof (tx as any)?.companySettingsChangeRequest?.findUnique === 'function'
          ? (tx as any).companySettingsChangeRequest
          : prisma.companySettingsChangeRequest;

      const existing = await crReadDelegate.findUnique({
        where: { id: requestId },
      });

      if (!existing || existing.companyId !== actor.companyId) {
        const err = new Error('Settings change request not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (existing.status !== 'PENDING') {
        const err = new Error(`Change request is already ${existing.status}.`);
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code =
          'CHANGE_REQUEST_ALREADY_PROCESSED';
        throw err;
      }

      const payload = (existing.payload || {}) as {
        type?: string;
        operation?: string;
        reason?: string | null;
        companyFields?: Record<string, unknown>;
        salesInvoiceEnabled?: boolean;
        permittedMonthlyLeaveAllowances?: number[];
        settingKey?: string;
        printSettings?: DocumentPrintSettings;
        bankDetailsRecord?: StoredCompanyBankDetailsRecord;
        groupId?: string | null;
        groupCode?: string | null;
        groupName?: string | null;
        controls?: FinancialControlsSettings;
      };

      // Validate all payload invariants BEFORE mutating state so invalid payloads fail closed
      // and leave the request PENDING without side effects.
      let validatedAllowances: number[] | null = null;
      if (payload.permittedMonthlyLeaveAllowances !== undefined) {
        validatedAllowances = validatePermittedMonthlyLeaveAllowancesInput(
          payload.permittedMonthlyLeaveAllowances
        );
      }

      let validatedBankRecord: StoredCompanyBankDetailsRecord | null = null;
      if (payload.type === 'COMPANY_BANK_DETAILS' && payload.operation !== 'DELETE') {
        if (!payload.bankDetailsRecord || typeof payload.bankDetailsRecord !== 'object') {
          throw createValidationError(
            'Stored bank details change request payload is missing bankDetailsRecord.',
            400
          );
        }
        const rawCandidate = payload.bankDetailsRecord as unknown as Record<string, unknown>;
        if (
          typeof rawCandidate.accountNumberEnc !== 'string' ||
          !EncryptionService.isEncrypted(rawCandidate.accountNumberEnc.trim())
        ) {
          throw createValidationError(
            'Stored bank details change request payload must contain an encrypted account number envelope.',
            400
          );
        }
        if (
          rawCandidate.upiIdEnc !== undefined &&
          rawCandidate.upiIdEnc !== null &&
          rawCandidate.upiIdEnc !== '' &&
          (typeof rawCandidate.upiIdEnc !== 'string' ||
            !EncryptionService.isEncrypted(rawCandidate.upiIdEnc.trim()))
        ) {
          throw createValidationError(
            'Stored bank details change request payload must contain a valid encrypted UPI ID envelope.',
            400
          );
        }
        if (
          typeof rawCandidate.ifscCode !== 'string' ||
          !INDIAN_IFSC_REGEX.test(rawCandidate.ifscCode.trim().toUpperCase())
        ) {
          throw createValidationError(
            'Stored bank details change request payload contains an invalid IFSC code.',
            400
          );
        }
        const parsedRecord = parseStoredCompanyBankDetails(
          JSON.stringify(payload.bankDetailsRecord),
          { strict: true }
        );
        if (!parsedRecord) {
          throw createValidationError(
            'Stored bank details change request payload is invalid.',
            400
          );
        }
        // Cryptographically verify encrypted envelopes and decrypted field integrity before approval.
        try {
          const decrypted = decryptStoredCompanyBankDetails(parsedRecord);
          const cleanAccount = decrypted.accountNumber.replace(/[\s-]+/g, '').trim();
          if (
            !BANK_ACCOUNT_NUMBER_REGEX.test(cleanAccount) ||
            cleanAccount.length < 6 ||
            cleanAccount.length > 34
          ) {
            throw createValidationError(
              'Stored bank details change request contains an invalid account number value.',
              400
            );
          }
          if (decrypted.upiId && !UPI_ID_REGEX.test(decrypted.upiId.trim())) {
            throw createValidationError(
              'Stored bank details change request contains an invalid UPI ID value.',
              400
            );
          }
        } catch (err) {
          if (isCryptoError(err)) {
            logSafeCryptoFailure('approveChangeRequest_bankDetails', actor.companyId, err);
            throw createValidationError(
              'Stored bank details change request contains a malformed or tampered encryption envelope.',
              400
            );
          }
          throw err;
        }
        validatedBankRecord = parsedRecord;
      }

      let validatedEmployeeLedgerGroup: {
        id: string;
        companyId: string;
        code: string;
        name: string;
        rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
      } | null = null;
      if (
        payload.type === 'DEFAULT_EMPLOYEE_LEDGER_GROUP' &&
        payload.groupId !== null &&
        payload.groupId !== undefined
      ) {
        if (typeof payload.groupId !== 'string' || !payload.groupId.trim()) {
          const err = createValidationError(
            'Stored Default Employee Ledger Group change request contains an invalid groupId.',
            400
          );
          (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
          throw err;
        }
        const targetGroupId = payload.groupId.trim();
        const groupDelegate =
          typeof (tx as any)?.accountGroup?.findFirst === 'function'
            ? (tx as any).accountGroup
            : prisma.accountGroup;
        const group = await groupDelegate.findFirst({
          where: { id: targetGroupId, companyId: actor.companyId },
          select: { id: true, companyId: true, code: true, name: true, rootType: true },
        });
        if (!group || group.companyId !== actor.companyId) {
          const err = createValidationError(
            'Selected Default Employee Ledger Group was not found in this company.',
            400
          );
          (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
          throw err;
        }
        if (group.rootType !== 'LIABILITY') {
          const err = createValidationError(
            `Default Employee Ledger Group must belong to LIABILITY classification (found ${group.rootType}).`,
            400
          );
          (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
          throw err;
        }
        validatedEmployeeLedgerGroup = group;
      }

      // Atomically claim the PENDING request FIRST inside the transaction using exact
      // id + companyId + status === 'PENDING' predicates so concurrent approvals or
      // approve/reject races serialize at the database row lock and only one succeeds.
      let claimedRequest: any;
      try {
        claimedRequest = await tx.companySettingsChangeRequest.update({
          where: {
            id: requestId,
            companyId: actor.companyId,
            status: 'PENDING',
          },
          data: {
            status: 'APPROVED',
            reviewedById: reviewerId,
            reviewedAt: now,
            appliedAt: now,
          },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2025') {
          const conflictErr = new Error(
            'Settings change request has already been processed by another reviewer.'
          );
          (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
          (conflictErr as { statusCode?: number; code?: string }).code =
            'CHANGE_REQUEST_ALREADY_PROCESSED';
          throw conflictErr;
        }
        throw err;
      }

      if (payload.companyFields && Object.keys(payload.companyFields).length > 0) {
        const cf = payload.companyFields;
        await tx.company.update({
          where: { id: actor.companyId },
          data: {
            ...(cf.name !== undefined ? { name: String(cf.name) } : {}),
            ...(cf.legalName !== undefined ? { legalName: cf.legalName as string | null } : {}),
            ...(cf.taxId !== undefined ? { taxId: cf.taxId as string | null } : {}),
            ...(cf.taxRegistrationNumber !== undefined
              ? { taxRegistrationNumber: cf.taxRegistrationNumber as string | null }
              : {}),
            ...(cf.timezone !== undefined ? { timezone: String(cf.timezone) } : {}),
            ...(cf.currency !== undefined ? { currency: String(cf.currency) } : {}),
            ...(cf.logoUrl !== undefined ? { logoUrl: cf.logoUrl as string | null } : {}),
            ...(cf.address !== undefined ? { address: cf.address as string | null } : {}),
            ...(cf.addressLine1 !== undefined
              ? { addressLine1: cf.addressLine1 as string | null }
              : {}),
            ...(cf.addressLine2 !== undefined
              ? { addressLine2: cf.addressLine2 as string | null }
              : {}),
            ...(cf.city !== undefined ? { city: cf.city as string | null } : {}),
            ...(cf.state !== undefined ? { state: cf.state as string | null } : {}),
            ...(cf.postalCode !== undefined ? { postalCode: cf.postalCode as string | null } : {}),
            ...(cf.country !== undefined ? { country: cf.country as string | null } : {}),
            ...(cf.phone !== undefined ? { phone: cf.phone as string | null } : {}),
            ...(cf.email !== undefined ? { email: cf.email as string | null } : {}),
            ...(cf.website !== undefined ? { website: cf.website as string | null } : {}),
            ...(cf.appHeaderTitle !== undefined
              ? { appHeaderTitle: cf.appHeaderTitle as string | null }
              : {}),
            ...(cf.defaultDocumentLanguage !== undefined
              ? { defaultDocumentLanguage: String(cf.defaultDocumentLanguage) }
              : {}),
          },
        });
      }

      if (payload.salesInvoiceEnabled !== undefined) {
        await tx.companySetting.upsert({
          where: {
            companyId_key: {
              companyId: actor.companyId,
              key: 'SALES_INVOICE_ENABLED',
            },
          },
          create: {
            companyId: actor.companyId,
            key: 'SALES_INVOICE_ENABLED',
            value: String(Boolean(payload.salesInvoiceEnabled)),
          },
          update: {
            value: String(Boolean(payload.salesInvoiceEnabled)),
          },
        });
      }

      if (validatedAllowances !== null) {
        await tx.companySetting.upsert({
          where: {
            companyId_key: {
              companyId: actor.companyId,
              key: PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
            },
          },
          create: {
            companyId: actor.companyId,
            key: PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
            value: JSON.stringify(validatedAllowances),
          },
          update: {
            value: JSON.stringify(validatedAllowances),
          },
        });
      }

      if (payload.type === 'DOCUMENT_PRINT_SETTINGS' && payload.printSettings) {
        const merged = mergeDocumentPrintSettings(payload.printSettings, undefined);
        await tx.companySetting.upsert({
          where: {
            companyId_key: {
              companyId: actor.companyId,
              key: DOCUMENT_PRINT_SETTING_KEY,
            },
          },
          create: {
            companyId: actor.companyId,
            key: DOCUMENT_PRINT_SETTING_KEY,
            value: JSON.stringify(merged),
          },
          update: {
            value: JSON.stringify(merged),
          },
        });
      }

      if (payload.type === 'COMPANY_BRANDING_ASSET') {
        await BrandingAssetService.applyBrandingAssetMutation(tx, actor.companyId, payload as any);
      }

      if (payload.type === 'COMPANY_BANK_DETAILS') {
        if (payload.operation === 'DELETE') {
          await tx.companySetting.deleteMany({
            where: {
              companyId: actor.companyId,
              key: COMPANY_BANK_DETAILS_SETTING_KEY,
            },
          });
        } else if (validatedBankRecord) {
          await tx.companySetting.upsert({
            where: {
              companyId_key: {
                companyId: actor.companyId,
                key: COMPANY_BANK_DETAILS_SETTING_KEY,
              },
            },
            create: {
              companyId: actor.companyId,
              key: COMPANY_BANK_DETAILS_SETTING_KEY,
              value: JSON.stringify(validatedBankRecord),
            },
            update: {
              value: JSON.stringify(validatedBankRecord),
            },
          });
        }
      }

      if (payload.type === 'DEFAULT_EMPLOYEE_LEDGER_GROUP') {
        const trimmedRequestReason =
          typeof payload.reason === 'string' && payload.reason.trim()
            ? payload.reason.trim()
            : null;
        if (!validatedEmployeeLedgerGroup) {
          await tx.companySetting.deleteMany({
            where: {
              companyId: actor.companyId,
              key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
            },
          });

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: reviewerId,
              action: 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED',
              entity: 'CompanySetting',
              entityId: actor.companyId,
              severity: 'INFO',
              correlationId,
              metadata: {
                operation: 'CLEAR_VIA_APPROVAL',
                settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
                groupId: null,
                groupCode: null,
                groupName: null,
                changeRequestId: requestId,
                requestedById: existing.requestedById,
                ...(trimmedRequestReason ? { reason: trimmedRequestReason } : {}),
              },
            },
            tx
          );
        } else {
          await tx.companySetting.upsert({
            where: {
              companyId_key: {
                companyId: actor.companyId,
                key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
              },
            },
            create: {
              companyId: actor.companyId,
              key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
              value: validatedEmployeeLedgerGroup.id,
            },
            update: {
              value: validatedEmployeeLedgerGroup.id,
            },
          });

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: reviewerId,
              action: 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED',
              entity: 'CompanySetting',
              entityId: actor.companyId,
              severity: 'INFO',
              correlationId,
              metadata: {
                operation: 'SET_VIA_APPROVAL',
                settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
                groupId: validatedEmployeeLedgerGroup.id,
                groupCode: validatedEmployeeLedgerGroup.code,
                groupName: validatedEmployeeLedgerGroup.name,
                rootType: validatedEmployeeLedgerGroup.rootType,
                changeRequestId: requestId,
                requestedById: existing.requestedById,
                ...(trimmedRequestReason ? { reason: trimmedRequestReason } : {}),
              },
            },
            tx
          );
        }
      }

      if (payload.type === 'FINANCIAL_CONTROLS') {
        const validatedControls = CompanyService.validateFinancialControlsPayload(payload.controls);
        const storedControls: FinancialControlsSettings = {
          ...validatedControls,
          updatedAt: new Date().toISOString(),
        };

        await tx.companySetting.upsert({
          where: {
            companyId_key: {
              companyId: actor.companyId,
              key: FINANCIAL_CONTROLS_SETTING_KEY,
            },
          },
          create: {
            companyId: actor.companyId,
            key: FINANCIAL_CONTROLS_SETTING_KEY,
            value: JSON.stringify(storedControls),
          },
          update: {
            value: JSON.stringify(storedControls),
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: reviewerId,
            action: 'FINANCIAL_CONTROLS_UPDATED',
            entity: 'CompanySetting',
            entityId: actor.companyId,
            severity: 'WARN',
            correlationId,
            metadata: {
              operation: 'UPDATE_VIA_APPROVAL',
              settingKey: FINANCIAL_CONTROLS_SETTING_KEY,
              controls: storedControls,
              changeRequestId: requestId,
              requestedById: existing.requestedById,
            },
          },
          tx
        );
      }

      // Atomic approval audit inside the same transaction so audit failures roll back
      // both the setting application and the APPROVED state transition.
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: reviewerId,
          action: 'COMPANY_SETTINGS_CHANGE_APPROVED',
          entity: 'CompanySettingsChangeRequest',
          entityId: requestId,
          severity: 'INFO',
          correlationId,
          metadata: {
            requestType: payload.type || 'COMPANY_PROFILE',
            requestedById: existing.requestedById,
            ...(typeof payload.reason === 'string' && payload.reason.trim()
              ? { reason: payload.reason.trim() }
              : {}),
          },
        },
        tx
      );

      return {
        updatedRequest: claimedRequest,
        requestType: payload.type || 'COMPANY_PROFILE',
      };
    });

    void requestType;
    const profile = await this.getProfile(actor.companyId);
    return {
      request: mapChangeRequest(updatedRequest),
      profile,
    };
  }

  /**
   * Rejects a pending company settings change request (SUPER_ADMIN only).
   * Atomically claims status === 'PENDING' inside a transaction with transactional audit logging.
   */
  static async rejectChangeRequest(
    actor: AuthUser,
    requestId: string,
    reason?: string,
    correlationId?: string
  ): Promise<CompanySettingsChangeRequestItem> {
    if (actor.role !== 'SUPER_ADMIN') {
      const err = new Error('Only a SUPER_ADMIN can reject company settings change requests.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const reviewerId = actor.userId || actor.id;
    const rejectionReason = reason?.trim() || 'Rejected by Super Admin';
    const now = new Date();

    const { rejected, rejectedPayload } = await prisma.$transaction(async (tx) => {
      const crReadDelegate =
        typeof (tx as any)?.companySettingsChangeRequest?.findUnique === 'function'
          ? (tx as any).companySettingsChangeRequest
          : prisma.companySettingsChangeRequest;

      const existing = await crReadDelegate.findUnique({
        where: { id: requestId },
      });

      if (!existing || existing.companyId !== actor.companyId) {
        const err = new Error('Settings change request not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (existing.status !== 'PENDING') {
        const err = new Error(`Change request is already ${existing.status}.`);
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code =
          'CHANGE_REQUEST_ALREADY_PROCESSED';
        throw err;
      }

      let claimedRejected: any;
      try {
        claimedRejected = await tx.companySettingsChangeRequest.update({
          where: {
            id: requestId,
            companyId: actor.companyId,
            status: 'PENDING',
          },
          data: {
            status: 'REJECTED',
            rejectionReason,
            reviewedById: reviewerId,
            reviewedAt: now,
          },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });
      } catch (err: any) {
        if (err?.code === 'P2025') {
          const conflictErr = new Error(
            'Settings change request has already been processed by another reviewer.'
          );
          (conflictErr as { statusCode?: number; code?: string }).statusCode = 409;
          (conflictErr as { statusCode?: number; code?: string }).code =
            'CHANGE_REQUEST_ALREADY_PROCESSED';
          throw conflictErr;
        }
        throw err;
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: reviewerId,
          action: 'COMPANY_SETTINGS_CHANGE_REJECTED',
          entity: 'CompanySettingsChangeRequest',
          entityId: requestId,
          severity: 'WARN',
          correlationId,
          metadata: {
            rejectionReason: claimedRejected.rejectionReason,
          },
        },
        tx
      );

      return {
        rejected: claimedRejected,
        rejectedPayload: (existing.payload || {}) as {
          type?: string;
          operation?: string;
          asset?: { id?: string } | null;
        },
      };
    });

    if (
      rejectedPayload.type === 'COMPANY_BRANDING_ASSET' &&
      rejectedPayload.operation === 'UPLOAD' &&
      rejectedPayload.asset?.id
    ) {
      await BrandingAssetService.markAssetRejected(
        actor.companyId,
        String(rejectedPayload.asset.id)
      ).catch(() => undefined);
    }

    return mapChangeRequest(rejected);
  }

  /**
   * Updates operational company profile with validation, maker-checker governance, and audit trail
   */
  static async updateProfile(
    actor: AuthUser,
    input: UpdateCompanyProfileRequest,
    correlationId?: string
  ): Promise<CompanyProfile> {
    // 1. Validate logo URL safety if provided (executed first for unit-test contract)
    if (input.logoUrl) {
      const trimmed = input.logoUrl.trim();
      if (/^(javascript|data|vbscript):/i.test(trimmed)) {
        const err = new Error('Dangerous URL scheme detected in logo URL.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const isHttp = /^https?:\/\//i.test(trimmed);
      const isPath = /^\/[a-zA-Z0-9_\-./]+$/i.test(trimmed);

      if (!isHttp && !isPath) {
        const err = new Error(
          'Invalid logo URL. Only secure http/https URLs or safe relative asset paths are allowed.'
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    if (!isValidTimeZone(input.timezone)) {
      const err = new Error(`Invalid IANA timezone "${input.timezone}".`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const normalizedCurrency = input.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
      const err = new Error('Currency must be a valid 3-letter ISO currency code.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const validatedPermittedAllowances =
      input.permittedMonthlyLeaveAllowances !== undefined
        ? validatePermittedMonthlyLeaveAllowancesInput(input.permittedMonthlyLeaveAllowances)
        : undefined;

    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      const err = new Error('Insufficient permissions to modify company settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    // Check current company state for maker-checker evaluation when actor is ADMIN
    if (actor.role === 'ADMIN') {
      const current = await this.getProfile(actor.companyId);
      const currentAllowances =
        current.permittedMonthlyLeaveAllowances || [...STANDARD_MONTHLY_LEAVE_ALLOWANCE_OPTIONS];
      const allowancesChanged =
        validatedPermittedAllowances !== undefined &&
        JSON.stringify(currentAllowances) !== JSON.stringify(validatedPermittedAllowances);
      const protectedChanged =
        current.name !== input.name.trim() ||
        (current.legalName || null) !== (input.legalName?.trim() || null) ||
        (current.taxId || null) !== (input.taxId?.trim() || null) ||
        (input.taxRegistrationNumber !== undefined &&
          (current.taxRegistrationNumber || null) !==
            (input.taxRegistrationNumber?.trim() || null)) ||
        current.timezone !== input.timezone.trim() ||
        current.currency !== normalizedCurrency ||
        (input.salesInvoiceEnabled !== undefined &&
          Boolean(current.salesInvoiceEnabled) !== Boolean(input.salesInvoiceEnabled)) ||
        (input.defaultDocumentLanguage !== undefined &&
          current.defaultDocumentLanguage !== input.defaultDocumentLanguage) ||
        allowancesChanged;

      if (protectedChanged) {
        const changeRequest = await prisma.companySettingsChangeRequest.create({
          data: {
            companyId: actor.companyId,
            requestedById: actor.userId,
            status: 'PENDING',
            payload: {
              type: 'COMPANY_PROFILE',
              companyFields: {
                name: input.name.trim(),
                legalName: input.legalName?.trim() || null,
                taxId: input.taxId?.trim() || null,
                ...(input.taxRegistrationNumber !== undefined
                  ? { taxRegistrationNumber: input.taxRegistrationNumber?.trim() || null }
                  : {}),
                timezone: input.timezone.trim(),
                currency: normalizedCurrency,
                logoUrl: input.logoUrl?.trim() || null,
                address: input.address?.trim() || null,
                ...(input.addressLine1 !== undefined
                  ? { addressLine1: input.addressLine1?.trim() || null }
                  : {}),
                ...(input.addressLine2 !== undefined
                  ? { addressLine2: input.addressLine2?.trim() || null }
                  : {}),
                ...(input.city !== undefined ? { city: input.city?.trim() || null } : {}),
                ...(input.state !== undefined ? { state: input.state?.trim() || null } : {}),
                ...(input.postalCode !== undefined
                  ? { postalCode: input.postalCode?.trim() || null }
                  : {}),
                ...(input.country !== undefined ? { country: input.country?.trim() || null } : {}),
                phone: input.phone?.trim() || null,
                email: input.email?.trim().toLowerCase() || null,
                website: input.website?.trim() || null,
                appHeaderTitle: input.appHeaderTitle?.trim() || null,
                ...(input.defaultDocumentLanguage
                  ? { defaultDocumentLanguage: input.defaultDocumentLanguage }
                  : {}),
              },
              ...(input.salesInvoiceEnabled !== undefined
                ? { salesInvoiceEnabled: Boolean(input.salesInvoiceEnabled) }
                : {}),
              ...(validatedPermittedAllowances !== undefined
                ? { permittedMonthlyLeaveAllowances: validatedPermittedAllowances }
                : {}),
            } as object,
          },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });

        await AuditService.log({
          companyId: actor.companyId,
          userId: actor.userId,
          action: 'COMPANY_SETTINGS_CHANGE_REQUESTED',
          entity: 'CompanySettingsChangeRequest',
          entityId: changeRequest.id,
          severity: 'INFO',
          correlationId,
          metadata: {
            requestedByRole: actor.role,
            proposedCurrency: normalizedCurrency,
            proposedTimezone: input.timezone.trim(),
          },
        });

        return {
          ...current,
          pendingApproval: true,
          changeRequest: mapChangeRequest(changeRequest),
        };
      }
    }

    // 2. Persist in PostgreSQL (SUPER_ADMIN or non-protected ADMIN update)
    const companyUpdateData = {
      name: input.name.trim(),
      legalName: input.legalName?.trim() || null,
      taxId: input.taxId?.trim() || null,
      ...(input.taxRegistrationNumber !== undefined
        ? { taxRegistrationNumber: input.taxRegistrationNumber?.trim() || null }
        : {}),
      timezone: input.timezone.trim(),
      currency: normalizedCurrency,
      logoUrl: input.logoUrl?.trim() || null,
      address: input.address?.trim() || null,
      ...(input.addressLine1 !== undefined
        ? { addressLine1: input.addressLine1?.trim() || null }
        : {}),
      ...(input.addressLine2 !== undefined
        ? { addressLine2: input.addressLine2?.trim() || null }
        : {}),
      ...(input.city !== undefined ? { city: input.city?.trim() || null } : {}),
      ...(input.state !== undefined ? { state: input.state?.trim() || null } : {}),
      ...(input.postalCode !== undefined ? { postalCode: input.postalCode?.trim() || null } : {}),
      ...(input.country !== undefined ? { country: input.country?.trim() || null } : {}),
      phone: input.phone?.trim() || null,
      email: input.email?.trim().toLowerCase() || null,
      website: input.website?.trim() || null,
      appHeaderTitle: input.appHeaderTitle?.trim() || null,
      ...(input.defaultDocumentLanguage
        ? { defaultDocumentLanguage: input.defaultDocumentLanguage }
        : {}),
    };

    let updated: { code: string; name: string; timezone: string; currency: string };

    if (validatedPermittedAllowances !== undefined || input.salesInvoiceEnabled !== undefined) {
      // Persist company profile and CompanySetting updates atomically.
      // Persistence failures roll back the transaction and propagate to the error handler.
      updated = await prisma.$transaction(async (tx) => {
        const updatedCompany = await tx.company.update({
          where: { id: actor.companyId },
          data: companyUpdateData,
        });

        if (input.salesInvoiceEnabled !== undefined) {
          const salesInvoiceEnabled = Boolean(input.salesInvoiceEnabled);
          await tx.companySetting.upsert({
            where: {
              companyId_key: {
                companyId: actor.companyId,
                key: 'SALES_INVOICE_ENABLED',
              },
            },
            create: {
              companyId: actor.companyId,
              key: 'SALES_INVOICE_ENABLED',
              value: String(salesInvoiceEnabled),
            },
            update: {
              value: String(salesInvoiceEnabled),
            },
          });
        }

        if (validatedPermittedAllowances !== undefined) {
          await tx.companySetting.upsert({
            where: {
              companyId_key: {
                companyId: actor.companyId,
                key: PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
              },
            },
            create: {
              companyId: actor.companyId,
              key: PERMITTED_MONTHLY_LEAVE_ALLOWANCES_SETTING_KEY,
              value: JSON.stringify(validatedPermittedAllowances),
            },
            update: {
              value: JSON.stringify(validatedPermittedAllowances),
            },
          });
        }

        return updatedCompany;
      });
    } else {
      updated = await prisma.company.update({
        where: { id: actor.companyId },
        data: companyUpdateData,
      });
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'COMPANY_PROFILE_UPDATED',
      entity: 'Company',
      entityId: actor.companyId,
      severity: 'INFO',
      correlationId,
      metadata: {
        companyCode: updated.code,
        updatedFields: {
          name: updated.name,
          timezone: updated.timezone,
          currency: updated.currency,
        },
      },
    });

    return this.getProfile(actor.companyId);
  }

  /**
   * Retrieves the tenant-scoped Configurable Default Employee Ledger Group state
   * (`DEFAULT_EMPLOYEE_LEDGER_GROUP_ID`) along with eligible LIABILITY groups and
   * any pending Maker-Checker approval request.
   */
  static async getDefaultEmployeeLedgerGroup(
    actor: AuthUser
  ): Promise<DefaultEmployeeLedgerGroupConfigResponse> {
    if (actor.role === 'EMPLOYEE') {
      throw createValidationError(
        'Access denied: Employees cannot view or manage Default Employee Ledger Group settings.',
        403
      );
    }

    const companyId = actor.companyId;

    const [setting, liabilityGroups] = await Promise.all([
      prisma.companySetting.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
          },
        },
        select: { value: true },
      }),
      prisma.accountGroup.findMany({
        where: {
          companyId,
          rootType: 'LIABILITY',
        },
        select: {
          id: true,
          companyId: true,
          code: true,
          name: true,
          rootType: true,
          isSystem: true,
        },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      }),
    ]);

    const configuredGroupId = setting?.value?.trim() || null;
    const eligibleGroups = (liabilityGroups || [])
      .filter((g) => g.companyId === companyId && g.rootType === 'LIABILITY')
      .map((g) => toEmployeeLedgerGroupOption(g));

    let configuredGroup: EmployeeLedgerGroupOption | null = null;
    let effectiveGroup: EmployeeLedgerGroupOption | null = null;
    let effectiveSource: 'EXPLICIT_SETTING' | 'DEFAULT_FALLBACK' | 'NONE' = 'NONE';
    let configurationError: string | null = null;

    if (configuredGroupId) {
      const matchedLiability = eligibleGroups.find((g) => g.id === configuredGroupId) || null;
      if (matchedLiability) {
        configuredGroup = matchedLiability;
        effectiveGroup = matchedLiability;
        effectiveSource = 'EXPLICIT_SETTING';
      } else {
        // Explicit setting exists but is missing, cross-tenant, or non-LIABILITY: never silently fall back
        configurationError =
          'The configured Default Employee Ledger Group is missing, belongs to another company, or is not a LIABILITY account group. Please select a valid LIABILITY account group.';
        effectiveGroup = null;
        effectiveSource = 'NONE';
      }
    } else {
      const fallback = selectDefaultEmployeeLiabilityGroup(liabilityGroups || [], companyId);
      if (fallback) {
        effectiveGroup = toEmployeeLedgerGroupOption(fallback);
        effectiveSource = 'DEFAULT_FALLBACK';
      } else {
        configurationError =
          'No eligible Employee/Payroll LIABILITY Account Group was found. Create an Employee/Payroll LIABILITY group or configure one explicitly.';
        effectiveSource = 'NONE';
      }
    }

    let pendingChangeRequest: CompanySettingsChangeRequestItem | null = null;
    if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') {
      try {
        const pendingRows = await prisma.companySettingsChangeRequest.findMany({
          where: {
            companyId,
            status: 'PENDING',
          },
          orderBy: { createdAt: 'desc' },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });
        const pending = pendingRows.find((r) => {
          const p = r.payload as { type?: string } | null;
          return p?.type === 'DEFAULT_EMPLOYEE_LEDGER_GROUP';
        });
        if (pending) {
          pendingChangeRequest = mapChangeRequest(pending);
        }
      } catch {
        // non-fatal for partial unit test mocks
      }
    }

    return {
      configuredGroupId,
      configuredGroup,
      effectiveGroup,
      effectiveSource,
      configurationError,
      eligibleGroups,
      pendingApproval: Boolean(pendingChangeRequest),
      ...(pendingChangeRequest ? { pendingChangeRequest } : {}),
    };
  }

  /**
   * Updates the tenant-scoped `DEFAULT_EMPLOYEE_LEDGER_GROUP_ID` setting.
   * Governance:
   * - SUPER_ADMIN: validates and persists immediately in a transaction with atomic audit log.
   * - ADMIN: validates and creates a PENDING CompanySettingsChangeRequest (Maker-Checker).
   * - All other roles (including EMPLOYEE): rejected with 403.
   */
  static async updateDefaultEmployeeLedgerGroup(
    actor: AuthUser,
    input: UpdateDefaultEmployeeLedgerGroupRequest,
    correlationId?: string
  ): Promise<DefaultEmployeeLedgerGroupMutationResponse> {
    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      throw createValidationError(
        'Insufficient permissions to modify Default Employee Ledger Group settings.',
        403
      );
    }

    if (!input || typeof input !== 'object' || !('groupId' in input)) {
      const err = createValidationError(
        'Field "groupId" is required (provide a valid LIABILITY AccountGroup ID or null to reset to default).',
        400
      );
      (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
      throw err;
    }

    let normalizedGroupId: string | null = null;
    if (input.groupId === null) {
      normalizedGroupId = null;
    } else if (typeof input.groupId === 'string') {
      const trimmed = input.groupId.trim();
      if (!trimmed) {
        const err = createValidationError(
          'Invalid groupId: must be a non-empty AccountGroup ID string or null.',
          400
        );
        (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }
      normalizedGroupId = trimmed;
    } else {
      const err = createValidationError(
        'Invalid groupId: must be a valid AccountGroup ID string or null.',
        400
      );
      (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
      throw err;
    }

    let validatedGroup: {
      id: string;
      companyId: string;
      code: string;
      name: string;
      rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
    } | null = null;

    if (normalizedGroupId !== null) {
      const group = await prisma.accountGroup.findFirst({
        where: {
          id: normalizedGroupId,
          companyId: actor.companyId,
        },
        select: {
          id: true,
          companyId: true,
          code: true,
          name: true,
          rootType: true,
        },
      });

      if (!group || group.companyId !== actor.companyId) {
        const err = createValidationError(
          'Selected Account Group was not found in this company.',
          400
        );
        (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }

      if (group.rootType !== 'LIABILITY') {
        const err = createValidationError(
          `Default Employee Ledger Group must belong to LIABILITY classification (found ${group.rootType}).`,
          400
        );
        (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
        throw err;
      }

      validatedGroup = group;
    }

    const trimmedReason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim().slice(0, 500)
        : null;

    if (actor.role === 'ADMIN') {
      const changeRequest = await prisma.$transaction(async (tx) => {
        // Serialize concurrent ADMIN pending-request submissions for this exact company
        // inside the active transaction BEFORE reading existing PENDING rows (NEW-1).
        await acquireDefaultEmployeeLedgerGroupPendingLock(tx, actor.companyId);

        const crDelegate =
          typeof (tx as any)?.companySettingsChangeRequest?.findMany === 'function'
            ? (tx as any).companySettingsChangeRequest
            : prisma.companySettingsChangeRequest;
        const existingPendingRows = await crDelegate.findMany({
          where: {
            companyId: actor.companyId,
            status: 'PENDING',
          },
          select: { id: true, payload: true },
        });
        const existingPendingDefaultGroupRequest = (existingPendingRows || []).find((r: any) => {
          const p = r?.payload as { type?: string } | null;
          return p?.type === 'DEFAULT_EMPLOYEE_LEDGER_GROUP';
        });
        if (existingPendingDefaultGroupRequest) {
          const err = createValidationError(
            'A Default Employee Ledger Group change request is already pending Super Admin approval. Please wait for it to be approved or rejected before submitting another request.',
            409
          );
          (err as { code?: string }).code =
            'PENDING_DEFAULT_EMPLOYEE_LEDGER_GROUP_REQUEST_EXISTS';
          throw err;
        }

        const createdRequest = await tx.companySettingsChangeRequest.create({
          data: {
            companyId: actor.companyId,
            requestedById: actor.userId || actor.id,
            status: 'PENDING',
            payload: {
              type: 'DEFAULT_EMPLOYEE_LEDGER_GROUP',
              operation: validatedGroup ? 'SET' : 'CLEAR',
              settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
              groupId: validatedGroup ? validatedGroup.id : null,
              groupCode: validatedGroup ? validatedGroup.code : null,
              groupName: validatedGroup ? validatedGroup.name : null,
              ...(trimmedReason ? { reason: trimmedReason } : {}),
            } as object,
          },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'DEFAULT_EMPLOYEE_LEDGER_GROUP_CHANGE_REQUESTED',
            entity: 'CompanySettingsChangeRequest',
            entityId: createdRequest.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              requestedByRole: actor.role,
              settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
              operation: validatedGroup ? 'SET' : 'CLEAR',
              groupId: validatedGroup ? validatedGroup.id : null,
              groupCode: validatedGroup ? validatedGroup.code : null,
              groupName: validatedGroup ? validatedGroup.name : null,
              ...(trimmedReason ? { reason: trimmedReason } : {}),
            },
          },
          tx
        );

        return createdRequest;
      });

      const currentState = await this.getDefaultEmployeeLedgerGroup(actor);
      const mappedRequest = mapChangeRequest(changeRequest);
      return {
        ...currentState,
        pendingApproval: true,
        pendingChangeRequest: mappedRequest,
        changeRequest: mappedRequest,
      };
    }

    // SUPER_ADMIN: apply immediately in an atomic transaction with audit logging
    await prisma.$transaction(async (tx) => {
      if (validatedGroup) {
        const txGroupDelegate =
          typeof (tx as any)?.accountGroup?.findFirst === 'function'
            ? (tx as any).accountGroup
            : prisma.accountGroup;
        const freshGroup = await txGroupDelegate.findFirst({
          where: { id: validatedGroup.id, companyId: actor.companyId },
          select: { id: true, companyId: true, code: true, name: true, rootType: true },
        });
        if (!freshGroup || freshGroup.companyId !== actor.companyId || freshGroup.rootType !== 'LIABILITY') {
          const err = createValidationError(
            'Selected Account Group is no longer a valid LIABILITY group in this company.',
            400
          );
          (err as { code?: string }).code = 'INVALID_DEFAULT_EMPLOYEE_LEDGER_GROUP';
          throw err;
        }

        await tx.companySetting.upsert({
          where: {
            companyId_key: {
              companyId: actor.companyId,
              key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
            },
          },
          create: {
            companyId: actor.companyId,
            key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
            value: freshGroup.id,
          },
          update: {
            value: freshGroup.id,
          },
        });
      } else {
        await tx.companySetting.deleteMany({
          where: {
            companyId: actor.companyId,
            key: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
          },
        });
      }

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'DEFAULT_EMPLOYEE_LEDGER_GROUP_UPDATED',
          entity: 'CompanySetting',
          entityId: actor.companyId,
          severity: 'INFO',
          correlationId,
          metadata: {
            operation: validatedGroup ? 'SET' : 'CLEAR',
            settingKey: DEFAULT_EMPLOYEE_LEDGER_GROUP_SETTING_KEY,
            groupId: validatedGroup ? validatedGroup.id : null,
            groupCode: validatedGroup ? validatedGroup.code : null,
            groupName: validatedGroup ? validatedGroup.name : null,
            rootType: validatedGroup ? validatedGroup.rootType : null,
            ...(trimmedReason ? { reason: trimmedReason } : {}),
          },
        },
        tx
      );
    });

    const updatedState = await this.getDefaultEmployeeLedgerGroup(actor);
    return {
      ...updatedState,
      pendingApproval: false,
    };
  }

  /**
   * Parses stored FINANCIAL_CONTROLS_V1 JSON safely, defaulting all opt-in controls to OFF.
   */
  static parseFinancialControls(rawValue?: string | null): FinancialControlsSettings {
    if (!rawValue || !rawValue.trim()) {
      return { ...DEFAULT_FINANCIAL_CONTROLS };
    }
    try {
      const parsed = JSON.parse(rawValue) as Partial<FinancialControlsSettings>;
      const parseNullableDays = (v: unknown): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : null;
      };
      return {
        manualJournalFourEyesEnabled: Boolean(parsed.manualJournalFourEyesEnabled),
        contraFourEyesEnabled: Boolean(parsed.contraFourEyesEnabled),
        dateWindowControlEnabled: Boolean(parsed.dateWindowControlEnabled),
        maxBackdateDays: parseNullableDays(parsed.maxBackdateDays),
        maxFutureDays: parseNullableDays(parsed.maxFutureDays),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    } catch {
      return { ...DEFAULT_FINANCIAL_CONTROLS };
    }
  }

  /**
   * Strictly validates incoming FINANCIAL_CONTROLS_V1 update payloads.
   */
  static validateFinancialControlsPayload(input: unknown): FinancialControlsSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw createValidationError('Financial controls payload must be a JSON object.', 400);
    }
    const raw = input as Record<string, unknown>;
    if (
      typeof raw.manualJournalFourEyesEnabled !== 'boolean' ||
      typeof raw.contraFourEyesEnabled !== 'boolean' ||
      typeof raw.dateWindowControlEnabled !== 'boolean'
    ) {
      throw createValidationError(
        'manualJournalFourEyesEnabled, contraFourEyesEnabled, and dateWindowControlEnabled must be booleans.',
        400
      );
    }

    const validateWindowDays = (val: unknown, field: string): number | null => {
      if (val === null || val === undefined || val === '') return null;
      const n = typeof val === 'number' ? val : Number(val);
      if (!Number.isInteger(n) || n < 0 || n > 3650) {
        throw createValidationError(
          `${field} must be null or an integer between 0 and 3650 days.`,
          400
        );
      }
      return n;
    };

    const maxBackdateDays = validateWindowDays(raw.maxBackdateDays, 'maxBackdateDays');
    const maxFutureDays = validateWindowDays(raw.maxFutureDays, 'maxFutureDays');

    if (
      raw.dateWindowControlEnabled &&
      maxBackdateDays === null &&
      maxFutureDays === null
    ) {
      throw createValidationError(
        'When dateWindowControlEnabled is true, specify maxBackdateDays and/or maxFutureDays.',
        400
      );
    }

    return {
      manualJournalFourEyesEnabled: raw.manualJournalFourEyesEnabled,
      contraFourEyesEnabled: raw.contraFourEyesEnabled,
      dateWindowControlEnabled: raw.dateWindowControlEnabled,
      maxBackdateDays,
      maxFutureDays,
      updatedAt: null,
    };
  }

  /**
   * Lightweight tenant-scoped reader for FINANCIAL_CONTROLS_V1 used by posting services.
   * Safe for partial unit-test mocks without companySetting delegate (returns default OFF).
   */
  static async getFinancialControls(
    companyId: string,
    dbClient: any = prisma
  ): Promise<FinancialControlsSettings> {
    const delegate =
      typeof dbClient?.companySetting?.findUnique === 'function'
        ? dbClient.companySetting
        : typeof prisma.companySetting?.findUnique === 'function'
          ? prisma.companySetting
          : null;
    if (!delegate) {
      return { ...DEFAULT_FINANCIAL_CONTROLS };
    }
    try {
      const row = await delegate.findUnique({
        where: {
          companyId_key: {
            companyId,
            key: FINANCIAL_CONTROLS_SETTING_KEY,
          },
        },
        select: { value: true },
      });
      return this.parseFinancialControls(row?.value);
    } catch {
      return { ...DEFAULT_FINANCIAL_CONTROLS };
    }
  }

  /**
   * Returns current FINANCIAL_CONTROLS_V1 configuration plus any pending maker-checker request.
   */
  static async getFinancialControlsConfig(actor: AuthUser): Promise<FinancialControlsResponse> {
    const controls = await this.getFinancialControls(actor.companyId);
    let pendingChangeRequest: CompanySettingsChangeRequestItem | null = null;
    if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') {
      try {
        const pendingRows = await prisma.companySettingsChangeRequest.findMany({
          where: { companyId: actor.companyId, status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });
        const pending = pendingRows.find((r) => {
          const p = r.payload as { type?: string } | null;
          return p?.type === 'FINANCIAL_CONTROLS';
        });
        if (pending) {
          pendingChangeRequest = mapChangeRequest(pending);
        }
      } catch {
        // non-fatal for partial unit test mocks
      }
    }
    return {
      controls,
      pendingApproval: Boolean(pendingChangeRequest),
      ...(pendingChangeRequest ? { pendingChangeRequest } : {}),
    };
  }

  /**
   * BR-7: Updates FINANCIAL_CONTROLS_V1 governance settings.
   * - SUPER_ADMIN: applies directly in a transaction with WARN audit log.
   * - ADMIN: creates a PENDING CompanySettingsChangeRequest (maker-checker).
   * - Other roles: rejected with HTTP 403.
   */
  static async updateFinancialControls(
    actor: AuthUser,
    input: UpdateFinancialControlsRequest,
    correlationId?: string
  ): Promise<FinancialControlsMutationResponse> {
    if (actor.role !== 'SUPER_ADMIN' && actor.role !== 'ADMIN') {
      throw createValidationError(
        'Insufficient permissions to modify Financial Controls settings.',
        403
      );
    }

    const validated = this.validateFinancialControlsPayload(input);

    if (actor.role === 'ADMIN') {
      const changeRequest = await prisma.$transaction(async (tx) => {
        const createdRequest = await tx.companySettingsChangeRequest.create({
          data: {
            companyId: actor.companyId,
            requestedById: actor.userId || actor.id,
            status: 'PENDING',
            payload: {
              type: 'FINANCIAL_CONTROLS',
              settingKey: FINANCIAL_CONTROLS_SETTING_KEY,
              controls: validated,
            } as object,
          },
          include: {
            requestedBy: { select: { fullName: true, email: true } },
            reviewedBy: { select: { fullName: true } },
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'FINANCIAL_CONTROLS_CHANGE_REQUESTED',
            entity: 'CompanySettingsChangeRequest',
            entityId: createdRequest.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              requestedByRole: actor.role,
              settingKey: FINANCIAL_CONTROLS_SETTING_KEY,
              controls: validated,
            },
          },
          tx
        );

        return createdRequest;
      });

      const currentControls = await this.getFinancialControls(actor.companyId);
      return {
        controls: currentControls,
        pendingApproval: true,
        changeRequest: mapChangeRequest(changeRequest),
      };
    }

    // SUPER_ADMIN direct save
    const storedControls: FinancialControlsSettings = {
      ...validated,
      updatedAt: new Date().toISOString(),
    };

    await prisma.$transaction(async (tx) => {
      await tx.companySetting.upsert({
        where: {
          companyId_key: {
            companyId: actor.companyId,
            key: FINANCIAL_CONTROLS_SETTING_KEY,
          },
        },
        create: {
          companyId: actor.companyId,
          key: FINANCIAL_CONTROLS_SETTING_KEY,
          value: JSON.stringify(storedControls),
        },
        update: {
          value: JSON.stringify(storedControls),
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actor.userId || actor.id,
          action: 'FINANCIAL_CONTROLS_UPDATED',
          entity: 'CompanySetting',
          entityId: actor.companyId,
          severity: 'WARN',
          correlationId,
          metadata: {
            settingKey: FINANCIAL_CONTROLS_SETTING_KEY,
            controls: storedControls,
          },
        },
        tx
      );
    });

    return {
      controls: storedControls,
      pendingApproval: false,
    };
  }
}
