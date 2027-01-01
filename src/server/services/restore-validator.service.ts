import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import {
  BRANDING_ASSETS_SETTING_KEY,
  DOCUMENT_BRANDING_SNAPSHOT_PREFIX,
} from '../../shared/branding.js';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_VERSION,
  BackupArchiveHeader,
  BackupArchiveLimits,
  BackupArchiveManifest,
  BackupCryptoError,
  BackupCryptoService,
  DecryptedEntryRecord,
  validateArchiveEntryPath,
} from '../security/backup-crypto.service.js';
import {
  BACKUP_SECRET_REF_PREFIX,
  BackupSecretBridge,
  BackupSecretBridgeError,
  PortableBankSecretsPayload,
} from '../security/backup-secret-bridge.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
  EXCLUDED_EPHEMERAL_COMPANY_MODELS,
  EXCLUDED_GLOBAL_MODELS,
  sortSelfReferencingRows,
} from './backup-schema-registry.js';
import { BACKUP_HISTORY_SETTING_KEY } from './backup.service.js';
import { PermissionService } from './permission.service.js';
import type { AppAction, AppModule, Role } from '../../shared/types.js';

/**
 * CoreERP Pre-Restore Archive Validator & Parser (Phase 11C — Remediated)
 *
 * Security & Integrity Guarantees:
 * - ALWAYS executes full cryptographic verification (`BackupCryptoService.verifyArchive`)
 *   BEFORE parsing a single row or touching any filesystem/database surface.
 * - Preserves `COMPANY_MISMATCH` (403) error classification instead of flattening to `INVALID_ARCHIVE`.
 * - Verifies format/version, schemaVersion, migrationCount, 47-model completeness, and strict
 *   exclusion of global `SystemSetting` and host-local `BACKUP_HISTORY_V1`.
 * - Dynamically validates every scalar type (`Decimal`, `DateTime`, `Int`, `Float`, `Boolean`,
 *   required non-nulls), EVERY Prisma DMMF enum membership, primary key uniqueness, `@unique` /
 *   `@@unique` constraints, self-referencing cycle freedom, and EVERY foreign-key reference.
 * - Enforces ALL 14 PostgreSQL SQL-only partial unique indexes, ALL 20 PostgreSQL CHECK
 *   constraints, and `EmployeeWorkPolicyRevision` non-overlapping date-range trigger invariants
 *   before any database write or safety backup runs.
 * - Dry-run validates `BackupSecretBridge` re-encryption across all 4 encrypted bank surfaces under
 *   the current instance's `BANK_ENCRYPTION_KEY` without ever writing plaintext secrets to disk or logs.
 * - Validates strict 1:1 file binding: every `ExpenseClaimAttachment` (with mandatory 64-hex SHA-256)
 *   and every active `BRANDING_ASSETS_V1` slot (binary + meta + optional validated fallback PNG)
 *   MUST exist with matching SHA-256, and ANY unreferenced archive file is rejected.
 * - Transfers file `Buffer` ownership without cloning to avoid doubling peak heap usage.
 */

const FIXED_DECIMAL_REGEX = /^-?\d+(\.\d+)?$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const SAFE_ASSET_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const PNG_MAGIC_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ZERO_DEC = new Prisma.Decimal(0);
const TWENTY_FOUR_DEC = new Prisma.Decimal(24);
const THIRTY_ONE_DEC = new Prisma.Decimal(31);

export type RestoreValidationErrorCode =
  | 'INVALID_ARCHIVE'
  | 'AUTH_FAILED'
  | 'COMPANY_MISMATCH'
  | 'INCOMPATIBLE_SCHEMA'
  | 'INCOMPATIBLE_MIGRATION'
  | 'MISSING_MODEL'
  | 'UNEXPECTED_MODEL'
  | 'CORRUPT_NDJSON'
  | 'COMPANY_ISOLATION_VIOLATION'
  | 'FOREIGN_KEY_VIOLATION'
  | 'CYCLE_DETECTED'
  | 'DUPLICATE_ID'
  | 'UNIQUE_CONSTRAINT_VIOLATION'
  | 'INVALID_DECIMAL'
  | 'INVALID_DATE'
  | 'INVALID_FIELD_VALUE'
  | 'INVALID_FILE_REFERENCE'
  | 'FILE_HASH_MISMATCH'
  | 'SECRET_VALIDATION_FAILED'
  | 'MISSING_SUPER_ADMIN'
  | 'FORBIDDEN_PRIVILEGE_ESCALATION';

export class RestoreValidationError extends Error {
  public readonly code: RestoreValidationErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: RestoreValidationErrorCode,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'RestoreValidationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface ValidatedRestoreFile {
  sourceArea: 'receipts' | 'branding';
  fileName: string;
  archivePath: string;
  sha256: string;
  byteLength: number;
  content: Buffer;
}

export interface RestoreValidationSummary {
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
  strippedHostBackupHistoryRows: number;
  warnings: string[];
}

export interface ValidatedRestoreBundle {
  header: BackupArchiveHeader;
  manifest: BackupArchiveManifest;
  archiveSha256: string;
  companyId: string;
  companyCode: string;
  companyName: string;
  /** Hydrated, type-checked, topologically ordered rows per model (with bank secrets re-encrypted for target key). */
  hydratedRowsByModel: Map<string, Record<string, unknown>[]>;
  /** Validated files ready for staged extraction. */
  files: ValidatedRestoreFile[];
  summary: RestoreValidationSummary;
  /** Explicitly zeroizes decrypted buffers and temporary structures. */
  dispose: () => void;
}

interface DmmfScalarFieldMeta {
  name: string;
  type: string;
  kind: string;
  isRequired: boolean;
  isUnique: boolean;
  isId: boolean;
  hasDefaultValue: boolean;
  isList: boolean;
}

interface DmmfFkMeta {
  fromFields: readonly string[];
  toModel: string;
  toFields: readonly string[];
  isRequired: boolean;
}

interface DmmfModelMeta {
  name: string;
  scalarFields: Map<string, DmmfScalarFieldMeta>;
  uniqueConstraints: readonly (readonly string[])[];
  foreignKeys: readonly DmmfFkMeta[];
}

const DMMF_MODEL_CACHE = new Map<string, DmmfModelMeta>();
let DMMF_ENUM_VALUES_CACHE: Map<string, Set<string>> | null = null;

function getDmmfEnumValues(enumName: string): Set<string> | null {
  if (!DMMF_ENUM_VALUES_CACHE) {
    DMMF_ENUM_VALUES_CACHE = new Map<string, Set<string>>();
    for (const enumDef of Prisma.dmmf.datamodel.enums) {
      DMMF_ENUM_VALUES_CACHE.set(
        enumDef.name,
        new Set(enumDef.values.map((v) => v.name))
      );
    }
  }
  return DMMF_ENUM_VALUES_CACHE.get(enumName) ?? null;
}

function getDmmfModelMeta(modelName: string): DmmfModelMeta {
  const cached = DMMF_MODEL_CACHE.get(modelName);
  if (cached) return cached;

  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === modelName);
  if (!model) {
    throw new RestoreValidationError(
      'INCOMPATIBLE_SCHEMA',
      `Model "${modelName}" is not present in the active Prisma schema.`,
      422
    );
  }

  const scalarFields = new Map<string, DmmfScalarFieldMeta>();
  const uniqueConstraints: (readonly string[])[] = [];
  const foreignKeys: DmmfFkMeta[] = [];

  for (const field of model.fields) {
    if (field.kind === 'object') {
      if (field.relationFromFields && field.relationFromFields.length > 0) {
        foreignKeys.push({
          fromFields: field.relationFromFields,
          toModel: field.type,
          toFields: field.relationToFields || ['id'],
          isRequired: field.isRequired,
        });
      }
    } else {
      scalarFields.set(field.name, {
        name: field.name,
        type: field.type,
        kind: field.kind,
        isRequired: field.isRequired,
        isUnique: field.isUnique,
        isId: field.isId,
        hasDefaultValue: field.hasDefaultValue,
        isList: field.isList,
      });
      if (field.isUnique && !field.isId) {
        uniqueConstraints.push([field.name]);
      }
    }
  }

  for (const composite of model.uniqueFields || []) {
    if (composite.length > 0) {
      uniqueConstraints.push(composite);
    }
  }

  const meta: DmmfModelMeta = {
    name: model.name,
    scalarFields,
    uniqueConstraints,
    foreignKeys,
  };
  DMMF_MODEL_CACHE.set(modelName, meta);
  return meta;
}

function parseNdjsonStrict(modelName: string, content: Buffer): Record<string, unknown>[] {
  if (content.length === 0) {
    return [];
  }
  const text = content.toString('utf8');
  const lines = text.split('\n');
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') {
      continue;
    }
    if (!line.trim()) {
      throw new RestoreValidationError(
        'CORRUPT_NDJSON',
        `Unexpected blank line at line ${i + 1} in db/${modelName}.ndjson.`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new RestoreValidationError(
        'CORRUPT_NDJSON',
        `Malformed JSON at line ${i + 1} in db/${modelName}.ndjson.`
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RestoreValidationError(
        'CORRUPT_NDJSON',
        `Expected JSON object at line ${i + 1} in db/${modelName}.ndjson.`
      );
    }
    rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

function detectSelfReferenceCycle(
  modelName: string,
  rows: Record<string, unknown>[],
  idField: string,
  parentField: string
): void {
  const parentById = new Map<string, string | null>();
  for (const row of rows) {
    const id = typeof row[idField] === 'string' ? (row[idField] as string) : '';
    const parent = typeof row[parentField] === 'string' ? (row[parentField] as string) : null;
    if (id) {
      parentById.set(id, parent);
    }
  }

  const state = new Map<string, 'visiting' | 'done'>();
  for (const id of parentById.keys()) {
    if (state.get(id) === 'done') continue;
    const chain = new Set<string>();
    let curr: string | null = id;
    while (curr !== null && parentById.has(curr)) {
      if (chain.has(curr)) {
        throw new RestoreValidationError(
          'CYCLE_DETECTED',
          `Circular self-reference detected in ${modelName}.${parentField} involving record "${curr}".`
        );
      }
      if (state.get(curr) === 'done') break;
      chain.add(curr);
      state.set(curr, 'visiting');
      curr = parentById.get(curr) ?? null;
    }
    for (const visitedId of chain) {
      state.set(visitedId, 'done');
    }
  }
}

function hydrateAndValidateRow(
  modelMeta: DmmfModelMeta,
  rawRow: Record<string, unknown>,
  rowIndex: number
): Record<string, unknown> {
  const hydrated: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(rawRow)) {
    if (!modelMeta.scalarFields.has(key)) {
      throw new RestoreValidationError(
        'INCOMPATIBLE_SCHEMA',
        `Unknown column "${key}" in ${modelMeta.name} row #${rowIndex + 1}.`,
        422
      );
    }
    if (val === undefined) continue;
    const field = modelMeta.scalarFields.get(key)!;

    if (val === null) {
      if (field.isRequired) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Required field ${modelMeta.name}.${key} is null in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = field.type === 'Json' ? Prisma.DbNull : null;
      continue;
    }

    if (field.type === 'Decimal') {
      if (typeof val !== 'string' || !FIXED_DECIMAL_REGEX.test(val.trim())) {
        throw new RestoreValidationError(
          'INVALID_DECIMAL',
          `Invalid Decimal value for ${modelMeta.name}.${key} in row #${rowIndex + 1}: expected canonical fixed-point decimal string.`,
          422
        );
      }
      try {
        const dec = new Prisma.Decimal(val.trim());
        if (!dec.isFinite()) {
          throw new Error('non-finite decimal');
        }
        hydrated[key] = dec;
      } catch {
        throw new RestoreValidationError(
          'INVALID_DECIMAL',
          `Unparseable Decimal value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      continue;
    }

    if (field.type === 'DateTime') {
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new RestoreValidationError(
          'INVALID_DATE',
          `Invalid DateTime value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      const parsedDate = new Date(val);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new RestoreValidationError(
          'INVALID_DATE',
          `Unparseable ISO DateTime for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = parsedDate;
      continue;
    }

    if (field.type === 'Int') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid Int value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = val;
      continue;
    }

    if (field.type === 'Float') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid Float value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = val;
      continue;
    }

    if (field.type === 'Boolean') {
      if (typeof val !== 'boolean') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid Boolean value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = val;
      continue;
    }

    if (field.kind === 'enum') {
      if (typeof val !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid enum value type for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      const allowedValues = getDmmfEnumValues(field.type);
      if (!allowedValues || !allowedValues.has(val)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid enum value "${val}" for ${modelMeta.name}.${key} (enum ${field.type}) in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = val;
      continue;
    }

    if (field.type === 'String') {
      if (typeof val !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Invalid String value for ${modelMeta.name}.${key} in row #${rowIndex + 1}.`,
          422
        );
      }
      hydrated[key] = val;
      continue;
    }

    if (field.type === 'Json') {
      hydrated[key] = val;
      continue;
    }

    hydrated[key] = val;
  }

  // Verify required scalar fields without defaults are present
  for (const field of modelMeta.scalarFields.values()) {
    if (field.isRequired && !(field.name in hydrated) && !field.hasDefaultValue) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Missing required field ${modelMeta.name}.${field.name} in row #${rowIndex + 1}.`,
        422
      );
    }
  }

  return hydrated;
}

function asOptionalDecimal(value: unknown): Prisma.Decimal | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Prisma.Decimal) return value;
  return new Prisma.Decimal(String(value));
}

function asOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' ? value : Number(value);
}

function asOptionalDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toUtcCalendarDayMs(value: unknown): number | null {
  const parsed = asOptionalDate(value);
  if (!parsed) return null;
  return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
}

function assertUniqueNonNull(
  modelName: string,
  constraintName: string,
  rows: readonly Record<string, unknown>[],
  keyExtractor: (row: Record<string, unknown>) => string | null
): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = keyExtractor(row);
    if (key === null) continue;
    if (seen.has(key)) {
      throw new RestoreValidationError(
        'UNIQUE_CONSTRAINT_VIOLATION',
        `Partial unique constraint "${constraintName}" violated in ${modelName} (duplicate key "${key}").`,
        409
      );
    }
    seen.add(key);
  }
}

/**
 * Validates all PostgreSQL SQL-only constraints that cannot be expressed in Prisma DMMF:
 * - All 11 SQL partial unique indexes
 * - All 20 SQL CHECK constraints (including Notification_audience_target_chk)
 * - `EmployeeWorkPolicyRevision` non-overlapping date-range trigger invariant
 */
function validatePostgreSqlConstraints(
  hydratedRowsByModel: Map<string, Record<string, unknown>[]>
): void {
  // === 1. All 15 PostgreSQL Partial Unique Indexes ===
  const branchAccesses = hydratedRowsByModel.get('UserBranchAccess') ?? [];
  // Phase 5A: Both UserBranchAccess partial unique indexes apply strictly to active rows.
  // Legacy rows omitting `isActive` default to active (matching PostgreSQL DEFAULT true).
  const isActiveAccessRow = (r: Record<string, unknown>): boolean => r.isActive !== false;
  assertUniqueNonNull(
    'UserBranchAccess',
    'UserBranchAccess_companyId_userId_single_primary_key',
    branchAccesses,
    (r) =>
      r.isPrimary === true && isActiveAccessRow(r)
        ? `${String(r.companyId)}:${String(r.userId)}`
        : null
  );
  assertUniqueNonNull(
    'UserBranchAccess',
    'UserBranchAccess_companyId_userId_branchId_active_key',
    branchAccesses,
    (r) =>
      isActiveAccessRow(r)
        ? `${String(r.companyId)}:${String(r.userId)}:${String(r.branchId)}`
        : null
  );

  // D1-B: Separate partial unique defaults for HQ/shared (branchId IS NULL) and per-branch (branchId IS NOT NULL)
  const bankAccounts = hydratedRowsByModel.get('CompanyBankAccount') ?? [];
  assertUniqueNonNull(
    'CompanyBankAccount',
    'CompanyBankAccount_companyId_default_unique',
    bankAccounts,
    (r) =>
      (r.branchId === null || r.branchId === undefined) &&
      r.isDefault === true &&
      r.isActive === true
        ? String(r.companyId)
        : null
  );
  assertUniqueNonNull(
    'CompanyBankAccount',
    'CompanyBankAccount_companyId_branchId_default_unique',
    bankAccounts,
    (r) =>
      typeof r.branchId === 'string' && r.isDefault === true && r.isActive === true
        ? `${String(r.companyId)}:${r.branchId}`
        : null
  );

  // D2-A: Dual partial unique indexes for DocumentNumberSequence (shared branchId IS NULL vs branch-scoped)
  const docSequences = hydratedRowsByModel.get('DocumentNumberSequence') ?? [];
  assertUniqueNonNull(
    'DocumentNumberSequence',
    'DocumentNumberSequence_companyId_shared_key',
    docSequences,
    (r) =>
      r.branchId === null || r.branchId === undefined
        ? `${String(r.companyId)}:${String(r.documentType)}:${String(r.prefix)}:${String(r.fiscalYear)}`
        : null
  );
  assertUniqueNonNull(
    'DocumentNumberSequence',
    'DocumentNumberSequence_companyId_branchId_key',
    docSequences,
    (r) =>
      typeof r.branchId === 'string'
        ? `${String(r.companyId)}:${r.branchId}:${String(r.documentType)}:${String(r.prefix)}:${String(r.fiscalYear)}`
        : null
  );

  const receipts = hydratedRowsByModel.get('CustomerReceipt') ?? [];
  assertUniqueNonNull(
    'CustomerReceipt',
    'CustomerReceipt_journalEntryId_unique_not_null',
    receipts,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );

  const employeesForUniqueCheck = hydratedRowsByModel.get('Employee') ?? [];
  assertUniqueNonNull(
    'Employee',
    'Employee_companyId_previousEmployeeId_not_null_key',
    employeesForUniqueCheck,
    (r) =>
      typeof r.previousEmployeeId === 'string' && r.previousEmployeeId.trim().length > 0
        ? `${String(r.companyId)}:${r.previousEmployeeId}`
        : null
  );

  const workPolicyRevisions = hydratedRowsByModel.get('EmployeeWorkPolicyRevision') ?? [];
  assertUniqueNonNull(
    'EmployeeWorkPolicyRevision',
    'EmployeeWorkPolicyRevision_companyId_employeeId_open_key',
    workPolicyRevisions,
    (r) =>
      r.effectiveTo === null || r.effectiveTo === undefined
        ? `${String(r.companyId)}:${String(r.employeeId)}`
        : null
  );

  const invoices = hydratedRowsByModel.get('Invoice') ?? [];
  assertUniqueNonNull(
    'Invoice',
    'Invoice_journalEntryId_unique_not_null',
    invoices,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );
  assertUniqueNonNull(
    'Invoice',
    'Invoice_quotationId_not_null_key',
    invoices,
    (r) => (typeof r.quotationId === 'string' ? r.quotationId : null)
  );

  const paymentVouchers = hydratedRowsByModel.get('PaymentVoucher') ?? [];
  assertUniqueNonNull(
    'PaymentVoucher',
    'PaymentVoucher_journalEntryId_unique_not_null',
    paymentVouchers,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );
  assertUniqueNonNull(
    'PaymentVoucher',
    'PaymentVoucher_reversalJournalEntryId_unique_not_null',
    paymentVouchers,
    (r) => (typeof r.reversalJournalEntryId === 'string' ? r.reversalJournalEntryId : null)
  );

  const quotations = hydratedRowsByModel.get('Quotation') ?? [];
  assertUniqueNonNull(
    'Quotation',
    'Quotation_companyId_conversionIdempotencyKey_not_null_key',
    quotations,
    (r) =>
      typeof r.conversionIdempotencyKey === 'string'
        ? `${String(r.companyId)}:${r.conversionIdempotencyKey}`
        : null
  );
  assertUniqueNonNull(
    'Quotation',
    'Quotation_companyId_idempotencyKey_not_null_key',
    quotations,
    (r) =>
      typeof r.idempotencyKey === 'string' ? `${String(r.companyId)}:${r.idempotencyKey}` : null
  );
  assertUniqueNonNull(
    'Quotation',
    'Quotation_convertedToInvoiceId_not_null_key',
    quotations,
    (r) => (typeof r.convertedToInvoiceId === 'string' ? r.convertedToInvoiceId : null)
  );

  // Phase 5E-A: FinalSettlement, FinalSettlementWriteOff & EmployeeRecoveryReceipt partial unique indexes
  const finalSettlements = hydratedRowsByModel.get('FinalSettlement') ?? [];
  assertUniqueNonNull(
    'FinalSettlement',
    'FinalSettlement_companyId_employeeId_active_key',
    finalSettlements,
    (r) =>
      r.status !== 'CANCELLED' && r.status !== 'REVERSED'
        ? `${String(r.companyId)}:${String(r.employeeId)}`
        : null
  );
  assertUniqueNonNull(
    'FinalSettlement',
    'FinalSettlement_journalEntryId_unique_not_null',
    finalSettlements,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );
  assertUniqueNonNull(
    'FinalSettlement',
    'FinalSettlement_reversalJournalEntryId_unique_not_null',
    finalSettlements,
    (r) => (typeof r.reversalJournalEntryId === 'string' ? r.reversalJournalEntryId : null)
  );

  const finalSettlementWriteOffs = hydratedRowsByModel.get('FinalSettlementWriteOff') ?? [];
  assertUniqueNonNull(
    'FinalSettlementWriteOff',
    'FinalSettlementWriteOff_journalEntryId_unique_not_null',
    finalSettlementWriteOffs,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );
  assertUniqueNonNull(
    'FinalSettlementWriteOff',
    'FinalSettlementWriteOff_reversalJournalEntryId_unique_not_null',
    finalSettlementWriteOffs,
    (r) => (typeof r.reversalJournalEntryId === 'string' ? r.reversalJournalEntryId : null)
  );

  const employeeRecoveryReceipts = hydratedRowsByModel.get('EmployeeRecoveryReceipt') ?? [];
  assertUniqueNonNull(
    'EmployeeRecoveryReceipt',
    'EmployeeRecoveryReceipt_journalEntryId_unique_not_null',
    employeeRecoveryReceipts,
    (r) => (typeof r.journalEntryId === 'string' ? r.journalEntryId : null)
  );
  assertUniqueNonNull(
    'EmployeeRecoveryReceipt',
    'EmployeeRecoveryReceipt_reversalJournalEntryId_unique_not_null',
    employeeRecoveryReceipts,
    (r) => (typeof r.reversalJournalEntryId === 'string' ? r.reversalJournalEntryId : null)
  );

  // Phase 5E-B2-A: EmployeeAdvanceAllocation partial unique indexes
  const ACTIVE_ADVANCE_ALLOCATION_STATUSES = new Set([
    'DRAFT',
    'APPROVED',
    'PARTIALLY_RECOVERED',
    'RECOVERED',
  ]);
  const employeeAdvanceAllocations = hydratedRowsByModel.get('EmployeeAdvanceAllocation') ?? [];
  assertUniqueNonNull(
    'EmployeeAdvanceAllocation',
    'EmployeeAdvanceAllocation_active_header_key',
    employeeAdvanceAllocations,
    (r) => {
      const status = String(r.status ?? 'DRAFT');
      if (
        (r.paymentVoucherLineId === null || r.paymentVoucherLineId === undefined) &&
        ACTIVE_ADVANCE_ALLOCATION_STATUSES.has(status)
      ) {
        return `${String(r.companyId)}:${String(r.employeeId)}:${String(r.paymentVoucherId)}`;
      }
      return null;
    }
  );
  assertUniqueNonNull(
    'EmployeeAdvanceAllocation',
    'EmployeeAdvanceAllocation_active_line_key',
    employeeAdvanceAllocations,
    (r) => {
      const status = String(r.status ?? 'DRAFT');
      if (
        typeof r.paymentVoucherLineId === 'string' &&
        ACTIVE_ADVANCE_ALLOCATION_STATUSES.has(status)
      ) {
        return `${String(r.companyId)}:${String(r.employeeId)}:${String(r.paymentVoucherId)}:${r.paymentVoucherLineId}`;
      }
      return null;
    }
  );

  // Phase 5E-C0: FinalSettlementAdvanceRecovery partial unique indexes
  const finalSettlementAdvanceRecoveries =
    hydratedRowsByModel.get('FinalSettlementAdvanceRecovery') ?? [];
  assertUniqueNonNull(
    'FinalSettlementAdvanceRecovery',
    'FinalSettlementAdvanceRecovery_header_unique_key',
    finalSettlementAdvanceRecoveries,
    (r) =>
      r.advanceAllocationId === null || r.advanceAllocationId === undefined
        ? `${String(r.finalSettlementId)}:${String(r.paymentVoucherId)}`
        : null
  );
  assertUniqueNonNull(
    'FinalSettlementAdvanceRecovery',
    'FinalSettlementAdvanceRecovery_allocation_unique_key',
    finalSettlementAdvanceRecoveries,
    (r) =>
      typeof r.advanceAllocationId === 'string'
        ? `${String(r.finalSettlementId)}:${r.advanceAllocationId}`
        : null
  );

  // === 2. All PostgreSQL CHECK Constraints ===
  // 1 & 2: Attendance
  for (const row of hydratedRowsByModel.get('Attendance') ?? []) {
    const worked = asOptionalNumber(row.actualWorkedMinutes);
    if (worked !== null && worked < 0) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Attendance("${String(row.id)}").actualWorkedMinutes must be >= 0.`,
        422
      );
    }
    const pairs = asOptionalNumber(row.punchPairsCount);
    if (pairs !== null && pairs < 0) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Attendance("${String(row.id)}").punchPairsCount must be >= 0.`,
        422
      );
    }
  }

  // 3, 4, 5: AttendanceInterval
  for (const row of hydratedRowsByModel.get('AttendanceInterval') ?? []) {
    const checkIn = asOptionalDate(row.checkIn);
    const checkOut = asOptionalDate(row.checkOut);
    if (checkIn && checkOut && checkOut.getTime() < checkIn.getTime()) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `AttendanceInterval("${String(row.id)}") checkOut must be >= checkIn.`,
        422
      );
    }
    const duration = asOptionalNumber(row.durationMinutes);
    if (duration !== null && duration < 0) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `AttendanceInterval("${String(row.id)}").durationMinutes must be >= 0.`,
        422
      );
    }
    const seq = asOptionalNumber(row.sequence);
    if (seq !== null && seq < 1) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `AttendanceInterval("${String(row.id)}").sequence must be >= 1.`,
        422
      );
    }
  }

  // 6: CustomerReceipt.receivableAmount
  for (const row of receipts) {
    const amount = asOptionalDecimal(row.amount);
    const receivableAmount = asOptionalDecimal(row.receivableAmount);
    if (receivableAmount !== null) {
      if (receivableAmount.lt(ZERO_DEC) || (amount !== null && receivableAmount.gt(amount))) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `CustomerReceipt("${String(row.id)}").receivableAmount must satisfy 0 <= receivableAmount <= amount.`,
          422
        );
      }
    }
  }

  // 7: CustomerReceiptLine.amount > 0
  for (const row of hydratedRowsByModel.get('CustomerReceiptLine') ?? []) {
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `CustomerReceiptLine("${String(row.id)}").amount must be > 0.`,
        422
      );
    }
  }

  // 8 & 9: Employee work policy bounds & Phase 5B rehire CHECK constraints
  for (const row of hydratedRowsByModel.get('Employee') ?? []) {
    const hours = asOptionalDecimal(row.dailyWorkingHours);
    if (hours !== null && (hours.lte(ZERO_DEC) || hours.gt(TWENTY_FOUR_DEC))) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Employee("${String(row.id)}").dailyWorkingHours must be > 0 and <= 24.`,
        422
      );
    }
    const allowance = asOptionalDecimal(row.monthlyLeaveAllowance);
    if (allowance !== null && (allowance.lt(ZERO_DEC) || allowance.gt(THIRTY_ONE_DEC))) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Employee("${String(row.id)}").monthlyLeaveAllowance must be >= 0 and <= 31.`,
        422
      );
    }
    const prevEmpId =
      typeof row.previousEmployeeId === 'string' && row.previousEmployeeId.trim().length > 0
        ? row.previousEmployeeId
        : null;
    if (prevEmpId !== null && prevEmpId === String(row.id)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Employee("${String(row.id)}").previousEmployeeId cannot reference itself.`,
        422
      );
    }
    const hasRehireApprovedBy =
      row.rehireApprovedById !== null && row.rehireApprovedById !== undefined;
    const hasRehireApprovedAt =
      row.rehireApprovedAt !== null && row.rehireApprovedAt !== undefined;
    const hasRehireReason = row.rehireReason !== null && row.rehireReason !== undefined;
    if (prevEmpId === null) {
      if (hasRehireApprovedBy || hasRehireApprovedAt || hasRehireReason) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Employee("${String(row.id)}") has rehire metadata without previousEmployeeId.`,
          422
        );
      }
    } else if (!hasRehireApprovedAt) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Employee("${String(row.id)}") with previousEmployeeId requires rehireApprovedAt.`,
        422
      );
    }
  }

  // 10, 11, 12 + Trigger: EmployeeWorkPolicyRevision bounds & non-overlapping ranges
  const revisionsByEmployee = new Map<string, Array<{ id: string; from: number; to: number | null }>>();
  for (const row of workPolicyRevisions) {
    const hours = asOptionalDecimal(row.dailyWorkingHours);
    if (hours !== null && (hours.lte(ZERO_DEC) || hours.gt(TWENTY_FOUR_DEC))) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeWorkPolicyRevision("${String(row.id)}").dailyWorkingHours must be > 0 and <= 24.`,
        422
      );
    }
    const allowance = asOptionalDecimal(row.monthlyLeaveAllowance);
    if (allowance !== null && (allowance.lt(ZERO_DEC) || allowance.gt(THIRTY_ONE_DEC))) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeWorkPolicyRevision("${String(row.id)}").monthlyLeaveAllowance must be >= 0 and <= 31.`,
        422
      );
    }
    const effectiveFrom = asOptionalDate(row.effectiveFrom);
    const effectiveTo = asOptionalDate(row.effectiveTo);
    if (!effectiveFrom) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeWorkPolicyRevision("${String(row.id)}") requires effectiveFrom.`,
        422
      );
    }
    if (effectiveTo && effectiveTo.getTime() < effectiveFrom.getTime()) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeWorkPolicyRevision("${String(row.id)}") effectiveTo must be >= effectiveFrom.`,
        422
      );
    }
    const groupKey = `${String(row.companyId)}:${String(row.employeeId)}`;
    const list = revisionsByEmployee.get(groupKey) ?? [];
    list.push({
      id: String(row.id),
      from: effectiveFrom.getTime(),
      to: effectiveTo ? effectiveTo.getTime() : null,
    });
    revisionsByEmployee.set(groupKey, list);
  }

  for (const [groupKey, intervals] of revisionsByEmployee.entries()) {
    intervals.sort((a, b) => a.from - b.from);
    for (let i = 1; i < intervals.length; i += 1) {
      const prev = intervals[i - 1];
      const curr = intervals[i];
      if (prev.to === null || prev.to >= curr.from) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Overlapping EmployeeWorkPolicyRevision date ranges detected for ${groupKey} between "${prev.id}" and "${curr.id}".`,
          422
        );
      }
    }
  }

  // 13, 14, 15: PaymentVoucher
  for (const row of paymentVouchers) {
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${String(row.id)}").amount must be > 0.`,
        422
      );
    }
    const excess = asOptionalDecimal(row.excessAdvanceAmount);
    if (excess !== null && excess.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${String(row.id)}").excessAdvanceAmount must be >= 0.`,
        422
      );
    }
    const settlement = asOptionalDecimal(row.settlementAmount);
    if (settlement !== null && settlement.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${String(row.id)}").settlementAmount must be >= 0.`,
        422
      );
    }
    // Phase 5E-C2-C1 & C2-D: Final Settlement payout voucher CHECK constraints
    const pvFinalSettlementId =
      typeof row.finalSettlementId === 'string' && row.finalSettlementId.length > 0
        ? row.finalSettlementId
        : null;
    if (pvFinalSettlementId) {
      // PaymentVoucher_fnf_single_settlement_chk
      if (excess !== null && !excess.equals(ZERO_DEC)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `PaymentVoucher("${String(row.id)}") linked to FinalSettlement must have null or zero excessAdvanceAmount (PaymentVoucher_fnf_single_settlement_chk).`,
          422
        );
      }
      // Phase 5E-C2-D (L-03): PaymentVoucher_fnf_post_sod_chk & PaymentVoucher_fnf_reversal_sod_chk
      const pvStatus = String(row.status ?? 'DRAFT');
      const pvCreatedBy =
        typeof row.createdByUserId === 'string' && row.createdByUserId.trim().length > 0
          ? row.createdByUserId
          : null;
      const pvApprovedBy =
        typeof row.approvedByUserId === 'string' && row.approvedByUserId.trim().length > 0
          ? row.approvedByUserId
          : null;
      const pvPostedBy =
        typeof row.postedByUserId === 'string' && row.postedByUserId.trim().length > 0
          ? row.postedByUserId
          : null;
      const pvReversedBy =
        typeof row.reversedByUserId === 'string' && row.reversedByUserId.trim().length > 0
          ? row.reversedByUserId
          : null;
      if (pvStatus === 'POSTED' || pvStatus === 'REVERSED') {
        if (
          pvCreatedBy === null ||
          pvApprovedBy === null ||
          pvPostedBy === null ||
          pvApprovedBy === pvCreatedBy ||
          pvPostedBy === pvCreatedBy
        ) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `PaymentVoucher("${String(row.id)}") linked to FinalSettlement in status ${pvStatus} violates posting SoD: approvedByUserId and postedByUserId must be non-null and distinct from createdByUserId (PaymentVoucher_fnf_post_sod_chk).`,
            422
          );
        }
      }
      if (pvStatus === 'REVERSED') {
        if (
          pvCreatedBy === null ||
          pvApprovedBy === null ||
          pvPostedBy === null ||
          pvReversedBy === null ||
          pvReversedBy === pvCreatedBy ||
          pvReversedBy === pvApprovedBy ||
          pvReversedBy === pvPostedBy
        ) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `PaymentVoucher("${String(row.id)}") linked to FinalSettlement in status REVERSED violates three-person reversal SoD: reversedByUserId must be non-null and distinct from createdByUserId, approvedByUserId, and postedByUserId (PaymentVoucher_fnf_reversal_sod_chk).`,
            422
          );
        }
      }
    }
  }

  // 16, 17, 18, 19: PaymentVoucherLine
  for (const row of hydratedRowsByModel.get('PaymentVoucherLine') ?? []) {
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucherLine("${String(row.id)}").amount must be > 0.`,
        422
      );
    }
    const excess = asOptionalDecimal(row.excessAdvanceAmount);
    if (excess !== null && excess.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucherLine("${String(row.id)}").excessAdvanceAmount must be >= 0.`,
        422
      );
    }
    const settlement = asOptionalDecimal(row.settlementAmount);
    if (settlement !== null && settlement.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucherLine("${String(row.id)}").settlementAmount must be >= 0.`,
        422
      );
    }
    if ((settlement === null) !== (excess === null)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucherLine("${String(row.id)}") must either set both settlementAmount and excessAdvanceAmount or leave both null.`,
        422
      );
    }
    if (settlement !== null && excess !== null && !settlement.plus(excess).equals(amount)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucherLine("${String(row.id)}") settlementAmount + excessAdvanceAmount must equal amount.`,
        422
      );
    }
  }

  // 20: Notification_audience_target_chk
  for (const row of hydratedRowsByModel.get('Notification') ?? []) {
    const audience = row.audience ?? 'ADMIN_ONLY';
    const hasTargetUserId = row.targetUserId !== null && row.targetUserId !== undefined;
    if (audience === 'ADMIN_ONLY' && hasTargetUserId) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Notification("${String(row.id)}") with audience ADMIN_ONLY must have null targetUserId (Notification_audience_target_chk).`,
        422
      );
    }
    if (audience === 'TARGET_USER' && !hasTargetUserId) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Notification("${String(row.id)}") with audience TARGET_USER must specify a non-null targetUserId (Notification_audience_target_chk).`,
        422
      );
    }
  }

  // Phase 5E-A: FinalSettlement CHECK constraints
  for (const row of finalSettlements) {
    const id = String(row.id);
    const periodStart = asOptionalDate(row.periodStartDate);
    const lastWorking = asOptionalDate(row.lastWorkingDate);
    if (periodStart && lastWorking && lastWorking.getTime() < periodStart.getTime()) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") lastWorkingDate must be >= periodStartDate (FinalSettlement_dates_chk).`,
        422
      );
    }

    const grossEarnings = asOptionalDecimal(row.grossEarnings) ?? ZERO_DEC;
    const totalDeductions = asOptionalDecimal(row.totalDeductions) ?? ZERO_DEC;
    const advanceRecoveryTotal = asOptionalDecimal(row.advanceRecoveryTotal) ?? ZERO_DEC;
    const netSettlementAmount = asOptionalDecimal(row.netSettlementAmount) ?? ZERO_DEC;
    const netPayableAmount = asOptionalDecimal(row.netPayableAmount) ?? ZERO_DEC;
    const settledPaidAmount = asOptionalDecimal(row.settledPaidAmount) ?? ZERO_DEC;
    const recoverableInitialAmount = asOptionalDecimal(row.recoverableInitialAmount) ?? ZERO_DEC;
    const recoverableCollectedAmount = asOptionalDecimal(row.recoverableCollectedAmount) ?? ZERO_DEC;
    const recoverableWrittenOffAmount = asOptionalDecimal(row.recoverableWrittenOffAmount) ?? ZERO_DEC;
    const recoverableRemainingAmount = asOptionalDecimal(row.recoverableRemainingAmount) ?? ZERO_DEC;

    const nonNegFields: Array<[string, typeof grossEarnings]> = [
      ['grossEarnings', grossEarnings],
      ['totalDeductions', totalDeductions],
      ['advanceRecoveryTotal', advanceRecoveryTotal],
      ['netPayableAmount', netPayableAmount],
      ['settledPaidAmount', settledPaidAmount],
      ['recoverableInitialAmount', recoverableInitialAmount],
      ['recoverableCollectedAmount', recoverableCollectedAmount],
      ['recoverableWrittenOffAmount', recoverableWrittenOffAmount],
      ['recoverableRemainingAmount', recoverableRemainingAmount],
    ];
    for (const [field, val] of nonNegFields) {
      if (val.lt(ZERO_DEC)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlement("${id}").${field} must be >= 0 (FinalSettlement_totals_nonneg_chk).`,
          422
        );
      }
    }

    if (!netSettlementAmount.equals(grossEarnings.minus(totalDeductions).minus(advanceRecoveryTotal))) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}").netSettlementAmount must equal grossEarnings - totalDeductions - advanceRecoveryTotal (FinalSettlement_net_math_chk).`,
        422
      );
    }

    const outcome = String(row.outcome ?? 'ZERO');
    const validOutcome =
      (outcome === 'PAYABLE' &&
        netSettlementAmount.gt(ZERO_DEC) &&
        netPayableAmount.equals(netSettlementAmount) &&
        recoverableInitialAmount.equals(ZERO_DEC)) ||
      (outcome === 'ZERO' &&
        netSettlementAmount.equals(ZERO_DEC) &&
        netPayableAmount.equals(ZERO_DEC) &&
        recoverableInitialAmount.equals(ZERO_DEC)) ||
      (outcome === 'RECOVERABLE' &&
        netSettlementAmount.lt(ZERO_DEC) &&
        netPayableAmount.equals(ZERO_DEC) &&
        recoverableInitialAmount.equals(netSettlementAmount.neg()));
    if (!validOutcome) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") outcome "${outcome}" is inconsistent with netSettlementAmount/netPayableAmount/recoverableInitialAmount (FinalSettlement_outcome_consistency_chk).`,
        422
      );
    }

    if (settledPaidAmount.gt(netPayableAmount)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}").settledPaidAmount must be <= netPayableAmount (FinalSettlement_settled_paid_bounds_chk).`,
        422
      );
    }

    if (
      !recoverableRemainingAmount.equals(
        recoverableInitialAmount.minus(recoverableCollectedAmount).minus(recoverableWrittenOffAmount)
      )
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}").recoverableRemainingAmount must equal recoverableInitialAmount - recoverableCollectedAmount - recoverableWrittenOffAmount (FinalSettlement_recoverable_math_chk).`,
        422
      );
    }

    const priorLedgerBalanceSnapshot = asOptionalDecimal(row.priorLedgerBalanceSnapshot) ?? ZERO_DEC;
    const newEarningsTotal = asOptionalDecimal(row.newEarningsTotal) ?? ZERO_DEC;
    const newDeductionsTotal = asOptionalDecimal(row.newDeductionsTotal) ?? ZERO_DEC;
    if (newEarningsTotal.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}").newEarningsTotal must be >= 0 (FinalSettlement_new_accruals_nonneg_chk).`,
        422
      );
    }
    if (newDeductionsTotal.lt(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}").newDeductionsTotal must be >= 0 (FinalSettlement_new_accruals_nonneg_chk).`,
        422
      );
    }

    const createdBy = typeof row.createdByUserId === 'string' ? row.createdByUserId : null;
    const accountsApprovedBy =
      typeof row.accountsApprovedByUserId === 'string' ? row.accountsApprovedByUserId : null;
    const postedBy = typeof row.postedByUserId === 'string' ? row.postedByUserId : null;
    const reversedBy = typeof row.reversedByUserId === 'string' ? row.reversedByUserId : null;
    if (accountsApprovedBy !== null && postedBy !== null && accountsApprovedBy === postedBy) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") violates four-eyes separation: accountsApprovedByUserId must differ from postedByUserId (FinalSettlement_four_eyes_post_chk).`,
        422
      );
    }
    if (createdBy !== null && accountsApprovedBy !== null && createdBy === accountsApprovedBy) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") violates three-person separation of duties: createdByUserId must differ from accountsApprovedByUserId (FinalSettlement_three_person_sod_chk).`,
        422
      );
    }
    if (createdBy !== null && postedBy !== null && createdBy === postedBy) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") violates three-person separation of duties: createdByUserId must differ from postedByUserId (FinalSettlement_three_person_sod_chk).`,
        422
      );
    }

    const status = String(row.status ?? 'DRAFT');
    if (status === 'ACCOUNTS_APPROVED' && accountsApprovedBy === null) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${id}") in status ACCOUNTS_APPROVED requires accountsApprovedByUserId distinct from createdByUserId (FinalSettlement_three_person_sod_chk).`,
        422
      );
    }
    if (status === 'POSTED' || status === 'SETTLED' || status === 'REVERSED') {
      if (accountsApprovedBy === null || postedBy === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlement("${id}") in status ${status} requires both accountsApprovedByUserId and postedByUserId (FinalSettlement_posted_actor_chk).`,
          422
        );
      }
      const hasJournal = typeof row.journalEntryId === 'string';
      const hasReversalJournal = typeof row.reversalJournalEntryId === 'string';
      const isPureZeroAllowed =
        (status === 'POSTED' || status === 'SETTLED') &&
        outcome === 'ZERO' &&
        priorLedgerBalanceSnapshot.equals(ZERO_DEC) &&
        grossEarnings.equals(ZERO_DEC) &&
        totalDeductions.equals(ZERO_DEC) &&
        advanceRecoveryTotal.equals(ZERO_DEC) &&
        newEarningsTotal.equals(ZERO_DEC) &&
        newDeductionsTotal.equals(ZERO_DEC) &&
        netSettlementAmount.equals(ZERO_DEC) &&
        netPayableAmount.equals(ZERO_DEC) &&
        recoverableInitialAmount.equals(ZERO_DEC) &&
        !hasReversalJournal;
      const isPriorBalanceOnlyPayableAllowed =
        outcome === 'PAYABLE' &&
        priorLedgerBalanceSnapshot.gt(ZERO_DEC) &&
        newEarningsTotal.equals(ZERO_DEC) &&
        newDeductionsTotal.equals(ZERO_DEC) &&
        advanceRecoveryTotal.equals(ZERO_DEC) &&
        grossEarnings.equals(priorLedgerBalanceSnapshot) &&
        totalDeductions.equals(ZERO_DEC) &&
        netSettlementAmount.equals(priorLedgerBalanceSnapshot) &&
        netPayableAmount.equals(priorLedgerBalanceSnapshot) &&
        recoverableInitialAmount.equals(ZERO_DEC) &&
        !hasReversalJournal;
      if (!hasJournal && !isPureZeroAllowed && !isPriorBalanceOnlyPayableAllowed) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlement("${id}") in status ${status} requires journalEntryId unless it is a pure zero-activity ZERO settlement or a prior-balance-only PAYABLE settlement (FinalSettlement_posted_journal_chk).`,
          422
        );
      }
      if (status === 'REVERSED') {
        if (reversedBy === null || postedBy === null) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `FinalSettlement("${id}") in status REVERSED requires both postedByUserId and reversedByUserId (FinalSettlement_reversed_actor_sod_chk).`,
            422
          );
        }
        if (reversedBy === postedBy) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `FinalSettlement("${id}") violates reversal separation of duties: reversedByUserId must differ from postedByUserId (FinalSettlement_reversed_actor_sod_chk).`,
            422
          );
        }
        const reversedValid =
          (hasJournal && hasReversalJournal) ||
          (!hasJournal && !hasReversalJournal && isPriorBalanceOnlyPayableAllowed);
        if (!reversedValid) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `FinalSettlement("${id}") in status REVERSED requires both journalEntryId and reversalJournalEntryId unless it is a prior-balance-only PAYABLE settlement (FinalSettlement_reversed_journal_chk).`,
            422
          );
        }
      }
      // Phase 5E-C2-C1: FinalSettlement_settled_balance_chk
      if (status === 'SETTLED') {
        const settledBalanceValid =
          (outcome === 'PAYABLE' && settledPaidAmount.equals(netPayableAmount)) ||
          (outcome === 'RECOVERABLE' && recoverableRemainingAmount.equals(ZERO_DEC)) ||
          (outcome === 'ZERO' &&
            netPayableAmount.equals(ZERO_DEC) &&
            recoverableRemainingAmount.equals(ZERO_DEC));
        if (!settledBalanceValid) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `FinalSettlement("${id}") in status SETTLED (${outcome}) violates settled balance consistency (FinalSettlement_settled_balance_chk).`,
            422
          );
        }
      }
    }
  }

  // Phase 5E-A: FinalSettlementLine CHECK constraints
  for (const row of hydratedRowsByModel.get('FinalSettlementLine') ?? []) {
    const lineNumber = asOptionalNumber(row.lineNumber);
    if (lineNumber === null || lineNumber < 1) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementLine("${String(row.id)}").lineNumber must be >= 1.`,
        422
      );
    }
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementLine("${String(row.id)}").amount must be > 0.`,
        422
      );
    }
  }

  // Phase 5E-A: FinalSettlementAdvanceRecovery CHECK constraints
  for (const row of hydratedRowsByModel.get('FinalSettlementAdvanceRecovery') ?? []) {
    const voucherAmountSnapshot = asOptionalDecimal(row.voucherAmountSnapshot);
    if (voucherAmountSnapshot === null || voucherAmountSnapshot.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementAdvanceRecovery("${String(row.id)}").voucherAmountSnapshot must be > 0.`,
        422
      );
    }
    const recoveryAmount = asOptionalDecimal(row.recoveryAmount);
    if (
      recoveryAmount === null ||
      recoveryAmount.lte(ZERO_DEC) ||
      recoveryAmount.gt(voucherAmountSnapshot)
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementAdvanceRecovery("${String(row.id)}").recoveryAmount must satisfy 0 < recoveryAmount <= voucherAmountSnapshot.`,
        422
      );
    }
  }

  // Phase 5E-C0: FinalSettlement currency lookup for write-off and recovery receipt currency checks
  const finalSettlementsByIdForCurrency = new Map<string, Record<string, unknown>>();
  for (const fs of finalSettlements) {
    if (typeof fs.id === 'string') {
      finalSettlementsByIdForCurrency.set(fs.id, fs);
    }
  }
  const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

  // Phase 5E-C2-C1 & C2-C4: Lookup maps for CompanyBankAccount, JournalEntry, and JournalLine
  const companyBankAccountsById = new Map<string, Record<string, unknown>>();
  for (const bank of hydratedRowsByModel.get('CompanyBankAccount') ?? []) {
    if (typeof bank.id === 'string') {
      companyBankAccountsById.set(bank.id, bank);
    }
  }
  const journalEntriesByIdFor5E = new Map<string, Record<string, unknown>>();
  for (const je of hydratedRowsByModel.get('JournalEntry') ?? []) {
    if (typeof je.id === 'string') {
      journalEntriesByIdFor5E.set(je.id, je);
    }
  }
  const journalLinesByJournalIdFor5E = new Map<string, Record<string, unknown>[]>();
  for (const jl of hydratedRowsByModel.get('JournalLine') ?? []) {
    if (typeof jl.journalId === 'string') {
      const list = journalLinesByJournalIdFor5E.get(jl.journalId) ?? [];
      list.push(jl);
      journalLinesByJournalIdFor5E.set(jl.journalId, list);
    }
  }

  const assertTwoLegPostedJournalParity = (params: {
    contextLabel: string;
    journalEntryId: string;
    expectedDebitLedgerId: string;
    expectedCreditLedgerId: string;
    expectedAmount: Prisma.Decimal;
    expectedReversalOfId?: string | null;
  }): void => {
    const je = journalEntriesByIdFor5E.get(params.journalEntryId);
    if (!je) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `${params.contextLabel} references missing JournalEntry("${params.journalEntryId}").`,
        422
      );
    }
    const jeStatus = String(je.status ?? '');
    if (jeStatus !== 'POSTED' && jeStatus !== 'REVERSED') {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `${params.contextLabel} linked JournalEntry("${params.journalEntryId}") must have status POSTED or REVERSED (found "${jeStatus}").`,
        422
      );
    }
    if (params.expectedReversalOfId) {
      const actualReversalOfId = typeof je.reversalOfId === 'string' ? je.reversalOfId : null;
      if (actualReversalOfId !== params.expectedReversalOfId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `${params.contextLabel} reversal JournalEntry("${params.journalEntryId}").reversalOfId ("${actualReversalOfId ?? 'null'}") must reference forward JournalEntry("${params.expectedReversalOfId}").`,
          422
        );
      }
    }
    const lines = journalLinesByJournalIdFor5E.get(params.journalEntryId) ?? [];
    if (lines.length < 2) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `${params.contextLabel} linked JournalEntry("${params.journalEntryId}") must have at least 2 balanced JournalLines (found ${lines.length}).`,
        422
      );
    }
    let totalDebit = ZERO_DEC;
    let totalCredit = ZERO_DEC;
    let expectedDebitLeg = ZERO_DEC;
    let expectedCreditLeg = ZERO_DEC;
    for (const line of lines) {
      const dr = asOptionalDecimal(line.debit) ?? ZERO_DEC;
      const cr = asOptionalDecimal(line.credit) ?? ZERO_DEC;
      totalDebit = totalDebit.plus(dr);
      totalCredit = totalCredit.plus(cr);
      if (line.ledgerId === params.expectedDebitLedgerId) {
        expectedDebitLeg = expectedDebitLeg.plus(dr);
      }
      if (line.ledgerId === params.expectedCreditLedgerId) {
        expectedCreditLeg = expectedCreditLeg.plus(cr);
      }
    }
    if (
      !totalDebit.equals(params.expectedAmount) ||
      !totalCredit.equals(params.expectedAmount) ||
      !expectedDebitLeg.equals(params.expectedAmount) ||
      !expectedCreditLeg.equals(params.expectedAmount)
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `${params.contextLabel} linked JournalEntry("${params.journalEntryId}") lines do not match expected DR AccountLedger("${params.expectedDebitLedgerId}") / CR AccountLedger("${params.expectedCreditLedgerId}") for ${params.expectedAmount.toFixed(4)} (observed totalDR=${totalDebit.toFixed(4)}, totalCR=${totalCredit.toFixed(4)}, legDR=${expectedDebitLeg.toFixed(4)}, legCR=${expectedCreditLeg.toFixed(4)}).`,
        422
      );
    }
  };

  // Phase 5E-C2-C2 & C2-C4: FinalSettlement <-> linked payout PaymentVoucher invariants, D4 dates, and SUM() reconciliation
  const postedPayoutSumBySettlement = new Map<string, Prisma.Decimal>();
  for (const row of paymentVouchers) {
    if (typeof row.finalSettlementId !== 'string' || row.finalSettlementId.length === 0) {
      continue;
    }
    const pvId = String(row.id);
    const parentFs = finalSettlementsByIdForCurrency.get(row.finalSettlementId);
    if (!parentFs) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `PaymentVoucher("${pvId}").finalSettlementId references missing FinalSettlement("${row.finalSettlementId}").`,
        422
      );
    }
    const fsOutcome = String(parentFs.outcome ?? '');
    if (fsOutcome !== 'PAYABLE') {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}") linked to FinalSettlement("${String(parentFs.id)}") requires outcome PAYABLE (found "${fsOutcome}").`,
        422
      );
    }
    if (typeof row.category === 'string' && row.category !== 'SALARY_EMPLOYEE') {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}") linked to FinalSettlement must have category SALARY_EMPLOYEE (found "${row.category}").`,
        422
      );
    }
    if (
      typeof row.currency === 'string' &&
      typeof parentFs.currency === 'string' &&
      row.currency.trim().toUpperCase() !== parentFs.currency.trim().toUpperCase()
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}").currency ("${row.currency}") must match FinalSettlement("${String(parentFs.id)}").currency ("${parentFs.currency}").`,
        422
      );
    }
    if (
      typeof row.paidToLedgerId === 'string' &&
      typeof parentFs.employeePayableLedgerId === 'string' &&
      row.paidToLedgerId !== parentFs.employeePayableLedgerId
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}").paidToLedgerId must match FinalSettlement("${String(parentFs.id)}").employeePayableLedgerId.`,
        422
      );
    }
    const pvStatus = String(row.status ?? 'DRAFT');
    const fsStatus = String(parentFs.status ?? 'DRAFT');
    if (
      (fsStatus === 'REVERSED' || fsStatus === 'CANCELLED') &&
      (pvStatus === 'DRAFT' || pvStatus === 'APPROVED' || pvStatus === 'POSTED')
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}") in active status ${pvStatus} cannot be linked to ${fsStatus} FinalSettlement("${String(parentFs.id)}").`,
        422
      );
    }
    // Decision D4: linked payout voucherDate must be on or after parent FinalSettlement.postingDate
    const pvDateDay = toUtcCalendarDayMs(row.voucherDate);
    const fsPostDateDay = toUtcCalendarDayMs(parentFs.postingDate);
    if (pvDateDay !== null && fsPostDateDay !== null && pvDateDay < fsPostDateDay) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `PaymentVoucher("${pvId}").voucherDate precedes parent FinalSettlement("${String(parentFs.id)}").postingDate (Decision D4).`,
        422
      );
    }
    if (pvStatus === 'POSTED') {
      const amt = asOptionalDecimal(row.amount) ?? ZERO_DEC;
      const prev = postedPayoutSumBySettlement.get(row.finalSettlementId) ?? ZERO_DEC;
      postedPayoutSumBySettlement.set(row.finalSettlementId, prev.plus(amt));
    }
  }
  for (const fs of finalSettlements) {
    const fsId = String(fs.id);
    const settledPaid = asOptionalDecimal(fs.settledPaidAmount) ?? ZERO_DEC;
    const expectedPostedSum = postedPayoutSumBySettlement.get(fsId) ?? ZERO_DEC;
    if (!settledPaid.equals(expectedPostedSum)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${fsId}").settledPaidAmount (${settledPaid.toFixed(4)}) does not match SUM(POSTED linked PaymentVoucher.amount) (${expectedPostedSum.toFixed(4)}).`,
        422
      );
    }
  }
  // Phase 5E-C2-C2 (MED-04): Reject child PaymentVoucherLine excessAdvanceAmount != NULL/0 on linked F&F payouts
  const linkedFnfVoucherIds = new Set<string>();
  for (const row of paymentVouchers) {
    if (
      typeof row.finalSettlementId === 'string' &&
      row.finalSettlementId.length > 0 &&
      typeof row.id === 'string'
    ) {
      linkedFnfVoucherIds.add(row.id);
    }
  }
  if (linkedFnfVoucherIds.size > 0) {
    for (const pvLine of hydratedRowsByModel.get('PaymentVoucherLine') ?? []) {
      const parentPvId =
        typeof pvLine.paymentVoucherId === 'string' ? pvLine.paymentVoucherId : '';
      if (!linkedFnfVoucherIds.has(parentPvId)) {
        continue;
      }
      const lineExcess = asOptionalDecimal(pvLine.excessAdvanceAmount);
      if (lineExcess !== null && !lineExcess.equals(ZERO_DEC)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `PaymentVoucherLine("${String(pvLine.id)}") belonging to Final Settlement payout PaymentVoucher("${parentPvId}") must have null or zero excessAdvanceAmount (PaymentVoucher_fnf_single_settlement_chk).`,
          422
        );
      }
    }
  }

  // Phase 5E-A, C2-C1 & C2-C4: FinalSettlementWriteOff CHECK constraints, parent outcome/status/D4/journal parity, and SUM reconciliation
  const approvedWriteOffSumBySettlement = new Map<string, Prisma.Decimal>();
  for (const row of finalSettlementWriteOffs) {
    const id = String(row.id);
    const parentFsId = typeof row.finalSettlementId === 'string' ? row.finalSettlementId : null;
    const parentFs = parentFsId ? finalSettlementsByIdForCurrency.get(parentFsId) : undefined;
    if (parentFsId && !parentFs) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `FinalSettlementWriteOff("${id}").finalSettlementId references missing FinalSettlement("${parentFsId}").`,
        422
      );
    }
    if (row.currency !== undefined && row.currency !== null) {
      const normalizedCurrency = String(row.currency).trim().toUpperCase();
      if (!CURRENCY_CODE_RE.test(normalizedCurrency)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}").currency must be a 3-letter uppercase ISO currency code.`,
          422
        );
      }
      if (parentFs && typeof parentFs.currency === 'string') {
        const parentCurrency = parentFs.currency.trim().toUpperCase();
        if (parentCurrency !== normalizedCurrency) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `FinalSettlementWriteOff("${id}").currency ("${normalizedCurrency}") must match parent FinalSettlement("${String(parentFs.id)}").currency ("${parentCurrency}").`,
            422
          );
        }
      }
    }
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementWriteOff("${id}").amount must be > 0.`,
        422
      );
    }
    const expenseLedgerId = typeof row.expenseLedgerId === 'string' ? row.expenseLedgerId : null;
    const recoverableLedgerId =
      typeof row.recoverableLedgerId === 'string' ? row.recoverableLedgerId : null;
    if (
      expenseLedgerId !== null &&
      recoverableLedgerId !== null &&
      expenseLedgerId === recoverableLedgerId
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementWriteOff("${id}") requires expenseLedgerId to differ from recoverableLedgerId (FinalSettlementWriteOff_ledgers_distinct_chk).`,
        422
      );
    }
    const requestedBy = typeof row.requestedByUserId === 'string' ? row.requestedByUserId : null;
    const approvedBy = typeof row.approvedByUserId === 'string' ? row.approvedByUserId : null;
    const rejectedBy = typeof row.rejectedByUserId === 'string' ? row.rejectedByUserId : null;
    const reversedBy = typeof row.reversedByUserId === 'string' ? row.reversedByUserId : null;
    if (requestedBy !== null && approvedBy !== null && requestedBy === approvedBy) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlementWriteOff("${id}") violates four-eyes separation: requestedByUserId must differ from approvedByUserId (FinalSettlementWriteOff_four_eyes_chk).`,
        422
      );
    }
    const status = String(row.status ?? 'PENDING');
    if (parentFs) {
      const parentOutcome = String(parentFs.outcome ?? '');
      if (parentOutcome !== 'RECOVERABLE') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") requires parent FinalSettlement("${String(parentFs.id)}") to have outcome RECOVERABLE (found "${parentOutcome}").`,
          422
        );
      }
      const parentStatus = String(parentFs.status ?? '');
      if (
        parentStatus !== 'POSTED' &&
        parentStatus !== 'SETTLED' &&
        parentStatus !== 'REVERSED'
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") cannot link to FinalSettlement("${String(parentFs.id)}") in status ${parentStatus}.`,
          422
        );
      }
      if (parentStatus === 'REVERSED' && (status === 'PENDING' || status === 'APPROVED')) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in active status ${status} cannot link to REVERSED FinalSettlement("${String(parentFs.id)}").`,
          422
        );
      }
      if (
        typeof parentFs.recoverableLedgerId === 'string' &&
        parentFs.recoverableLedgerId.length > 0 &&
        recoverableLedgerId !== null &&
        recoverableLedgerId !== parentFs.recoverableLedgerId
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}").recoverableLedgerId ("${recoverableLedgerId}") must match parent FinalSettlement("${String(parentFs.id)}").recoverableLedgerId ("${parentFs.recoverableLedgerId}").`,
          422
        );
      }
      // Decision D4: writeOffDate >= parent FinalSettlement.postingDate
      const writeOffDay = toUtcCalendarDayMs(row.writeOffDate);
      const fsPostDay = toUtcCalendarDayMs(parentFs.postingDate);
      if (writeOffDay !== null && fsPostDay !== null && writeOffDay < fsPostDay) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}").writeOffDate precedes parent FinalSettlement("${String(parentFs.id)}").postingDate (Decision D4).`,
          422
        );
      }
    }
    if (status === 'REJECTED') {
      if (rejectedBy === null || (requestedBy !== null && rejectedBy === requestedBy)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status REJECTED requires rejectedByUserId distinct from requestedByUserId (FinalSettlementWriteOff_rejected_actor_chk).`,
          422
        );
      }
    }
    if (status === 'APPROVED' || status === 'REVERSED') {
      if (approvedBy === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status ${status} requires approvedByUserId (FinalSettlementWriteOff_approved_actor_chk).`,
          422
        );
      }
      if (typeof row.journalEntryId !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status ${status} requires journalEntryId (FinalSettlementWriteOff_approved_journal_chk).`,
          422
        );
      }
    }
    if (status === 'REVERSED') {
      if (typeof row.reversalJournalEntryId !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status REVERSED requires reversalJournalEntryId (FinalSettlementWriteOff_reversed_journal_chk).`,
          422
        );
      }
      if (reversedBy === null || approvedBy === null || reversedBy === approvedBy) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status REVERSED requires non-null reversedByUserId and approvedByUserId with distinct IDs (FinalSettlementWriteOff_reversed_actor_sod_chk).`,
          422
        );
      }
      if (asOptionalDate(row.reversedAt) === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementWriteOff("${id}") in status REVERSED requires a valid reversedAt timestamp.`,
          422
        );
      }
    }
    if (
      (status === 'APPROVED' || status === 'REVERSED') &&
      typeof row.journalEntryId === 'string' &&
      expenseLedgerId &&
      recoverableLedgerId
    ) {
      assertTwoLegPostedJournalParity({
        contextLabel: `FinalSettlementWriteOff("${id}")`,
        journalEntryId: row.journalEntryId,
        expectedDebitLedgerId: expenseLedgerId,
        expectedCreditLedgerId: recoverableLedgerId,
        expectedAmount: amount,
      });
    }
    if (
      status === 'REVERSED' &&
      typeof row.reversalJournalEntryId === 'string' &&
      typeof row.journalEntryId === 'string' &&
      expenseLedgerId &&
      recoverableLedgerId
    ) {
      assertTwoLegPostedJournalParity({
        contextLabel: `FinalSettlementWriteOff("${id}") reversal`,
        journalEntryId: row.reversalJournalEntryId,
        expectedDebitLedgerId: recoverableLedgerId,
        expectedCreditLedgerId: expenseLedgerId,
        expectedAmount: amount,
        expectedReversalOfId: row.journalEntryId,
      });
    }
    if (status === 'APPROVED' && parentFsId) {
      const prev = approvedWriteOffSumBySettlement.get(parentFsId) ?? ZERO_DEC;
      approvedWriteOffSumBySettlement.set(parentFsId, prev.plus(amount));
    }
  }

  // Phase 5E-A, C2-C1 & C2-C4: EmployeeRecoveryReceipt CHECK constraints, bankAccountId relation, parent outcome/status/D4/journal parity, and SUM reconciliation
  const postedRecoverySumBySettlement = new Map<string, Prisma.Decimal>();
  for (const row of employeeRecoveryReceipts) {
    const id = String(row.id);
    const parentFsId = typeof row.finalSettlementId === 'string' ? row.finalSettlementId : null;
    const parentFs = parentFsId ? finalSettlementsByIdForCurrency.get(parentFsId) : undefined;
    if (parentFsId && !parentFs) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `EmployeeRecoveryReceipt("${id}").finalSettlementId references missing FinalSettlement("${parentFsId}").`,
        422
      );
    }
    if (row.currency !== undefined && row.currency !== null) {
      const normalizedCurrency = String(row.currency).trim().toUpperCase();
      if (!CURRENCY_CODE_RE.test(normalizedCurrency)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}").currency must be a 3-letter uppercase ISO currency code.`,
          422
        );
      }
      if (parentFs && typeof parentFs.currency === 'string') {
        const parentCurrency = parentFs.currency.trim().toUpperCase();
        if (parentCurrency !== normalizedCurrency) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `EmployeeRecoveryReceipt("${id}").currency ("${normalizedCurrency}") must match parent FinalSettlement("${String(parentFs.id)}").currency ("${parentCurrency}").`,
            422
          );
        }
      }
    }
    const amount = asOptionalDecimal(row.amount);
    if (amount === null || amount.lte(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeRecoveryReceipt("${id}").amount must be > 0.`,
        422
      );
    }
    const receivingLedgerId =
      typeof row.receivingLedgerId === 'string' ? row.receivingLedgerId : null;
    const recoverableLedgerId =
      typeof row.recoverableLedgerId === 'string' ? row.recoverableLedgerId : null;
    if (
      receivingLedgerId !== null &&
      recoverableLedgerId !== null &&
      receivingLedgerId === recoverableLedgerId
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeRecoveryReceipt("${id}") requires receivingLedgerId to differ from recoverableLedgerId (EmployeeRecoveryReceipt_ledgers_distinct_chk).`,
        422
      );
    }
    // Phase 5E-C2-D (L-02): Mandatory transaction/receipt date + bank identification rules
    if (toUtcCalendarDayMs(row.receiptDate) === null) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeRecoveryReceipt("${id}").receiptDate is required and must be a valid calendar date.`,
        422
      );
    }
    const paymentMethod =
      typeof row.paymentMethod === 'string' ? row.paymentMethod : 'BANK_TRANSFER';
    if (
      row.bankAccountUnidentified !== undefined &&
      row.bankAccountUnidentified !== null &&
      typeof row.bankAccountUnidentified !== 'boolean'
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeRecoveryReceipt("${id}").bankAccountUnidentified must be a boolean.`,
        422
      );
    }
    const bankAccountUnidentified = row.bankAccountUnidentified === true;
    const hasBankAccountId = row.bankAccountId !== undefined && row.bankAccountId !== null;
    const counterpartyName =
      typeof row.counterpartyName === 'string' ? row.counterpartyName.trim() : '';
    const hasUnidentifiedBankExplanation =
      row.unidentifiedBankExplanation !== undefined && row.unidentifiedBankExplanation !== null;
    const unidentifiedBankExplanation =
      typeof row.unidentifiedBankExplanation === 'string'
        ? row.unidentifiedBankExplanation.trim()
        : '';

    if (paymentMethod === 'CASH' && (hasBankAccountId || bankAccountUnidentified)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeRecoveryReceipt("${id}") with paymentMethod CASH must not reference a CompanyBankAccount or set bankAccountUnidentified=true (EmployeeRecoveryReceipt_cash_no_bank_chk).`,
        422
      );
    }

    if (bankAccountUnidentified) {
      if (paymentMethod !== 'BANK_TRANSFER') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") may set bankAccountUnidentified=true only for paymentMethod BANK_TRANSFER (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
      if (hasBankAccountId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") with bankAccountUnidentified=true must have bankAccountId=null (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
      if (counterpartyName.length === 0) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") with bankAccountUnidentified=true requires a non-blank counterpartyName (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
      if (unidentifiedBankExplanation.length === 0) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") with bankAccountUnidentified=true requires a non-blank unidentifiedBankExplanation (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
    } else {
      if (hasUnidentifiedBankExplanation) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") must have unidentifiedBankExplanation=null when bankAccountUnidentified=false (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
      if (paymentMethod === 'BANK_TRANSFER' && !hasBankAccountId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") with paymentMethod BANK_TRANSFER and null bankAccountId requires bankAccountUnidentified=true with non-blank counterpartyName and unidentifiedBankExplanation (EmployeeRecoveryReceipt_bank_identification_chk).`,
          422
        );
      }
    }

    if (hasBankAccountId) {
      const bankAccountId = String(row.bankAccountId);
      const bankAccount = companyBankAccountsById.get(bankAccountId);
      if (!bankAccount) {
        throw new RestoreValidationError(
          'FOREIGN_KEY_VIOLATION',
          `EmployeeRecoveryReceipt("${id}") references missing CompanyBankAccount("${bankAccountId}").`,
          422
        );
      }
      if (
        typeof bankAccount.companyId === 'string' &&
        typeof row.companyId === 'string' &&
        bankAccount.companyId !== row.companyId
      ) {
        throw new RestoreValidationError(
          'COMPANY_ISOLATION_VIOLATION',
          `EmployeeRecoveryReceipt("${id}") references CompanyBankAccount("${bankAccountId}") belonging to a different company.`,
          422
        );
      }
      if (
        typeof bankAccount.ledgerId !== 'string' ||
        bankAccount.ledgerId.trim().length === 0
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") references CompanyBankAccount("${bankAccountId}") which is missing a mapped ledgerId.`,
          422
        );
      }
      if (receivingLedgerId !== null && bankAccount.ledgerId !== receivingLedgerId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}").receivingLedgerId ("${receivingLedgerId}") does not match CompanyBankAccount("${bankAccountId}").ledgerId ("${bankAccount.ledgerId}").`,
          422
        );
      }
    }
    const createdBy = typeof row.createdByUserId === 'string' ? row.createdByUserId : null;
    const voidedBy = typeof row.voidedByUserId === 'string' ? row.voidedByUserId : null;
    const status = String(row.status ?? 'POSTED');
    if (parentFs) {
      const parentOutcome = String(parentFs.outcome ?? '');
      if (parentOutcome !== 'RECOVERABLE') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") requires parent FinalSettlement("${String(parentFs.id)}") to have outcome RECOVERABLE (found "${parentOutcome}").`,
          422
        );
      }
      const parentStatus = String(parentFs.status ?? '');
      if (
        parentStatus !== 'POSTED' &&
        parentStatus !== 'SETTLED' &&
        parentStatus !== 'REVERSED'
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") cannot link to FinalSettlement("${String(parentFs.id)}") in status ${parentStatus}.`,
          422
        );
      }
      if (parentStatus === 'REVERSED' && status === 'POSTED') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") in active status POSTED cannot link to REVERSED FinalSettlement("${String(parentFs.id)}").`,
          422
        );
      }
      if (
        typeof parentFs.recoverableLedgerId === 'string' &&
        parentFs.recoverableLedgerId.length > 0 &&
        recoverableLedgerId !== null &&
        recoverableLedgerId !== parentFs.recoverableLedgerId
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}").recoverableLedgerId ("${recoverableLedgerId}") must match parent FinalSettlement("${String(parentFs.id)}").recoverableLedgerId ("${parentFs.recoverableLedgerId}").`,
          422
        );
      }
      // Decision D4: receiptDate >= parent FinalSettlement.postingDate
      const receiptDay = toUtcCalendarDayMs(row.receiptDate);
      const fsPostDay = toUtcCalendarDayMs(parentFs.postingDate);
      if (receiptDay !== null && fsPostDay !== null && receiptDay < fsPostDay) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}").receiptDate precedes parent FinalSettlement("${String(parentFs.id)}").postingDate (Decision D4).`,
          422
        );
      }
    }
    if (status === 'POSTED' || status === 'VOID') {
      if (typeof row.journalEntryId !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") in status ${status} requires journalEntryId (EmployeeRecoveryReceipt_posted_journal_chk).`,
          422
        );
      }
    }
    if (status === 'VOID') {
      if (typeof row.reversalJournalEntryId !== 'string') {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") in status VOID requires reversalJournalEntryId (EmployeeRecoveryReceipt_void_journal_chk).`,
          422
        );
      }
      if (voidedBy === null || createdBy === null || voidedBy === createdBy) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") in status VOID requires non-null createdByUserId and voidedByUserId with distinct IDs (EmployeeRecoveryReceipt_void_actor_chk).`,
          422
        );
      }
      if (asOptionalDate(row.voidedAt) === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeRecoveryReceipt("${id}") in status VOID requires a valid voidedAt timestamp.`,
          422
        );
      }
    }
    if (
      (status === 'POSTED' || status === 'VOID') &&
      typeof row.journalEntryId === 'string' &&
      receivingLedgerId &&
      recoverableLedgerId
    ) {
      assertTwoLegPostedJournalParity({
        contextLabel: `EmployeeRecoveryReceipt("${id}")`,
        journalEntryId: row.journalEntryId,
        expectedDebitLedgerId: receivingLedgerId,
        expectedCreditLedgerId: recoverableLedgerId,
        expectedAmount: amount,
      });
    }
    if (
      status === 'VOID' &&
      typeof row.reversalJournalEntryId === 'string' &&
      typeof row.journalEntryId === 'string' &&
      receivingLedgerId &&
      recoverableLedgerId
    ) {
      assertTwoLegPostedJournalParity({
        contextLabel: `EmployeeRecoveryReceipt("${id}") reversal`,
        journalEntryId: row.reversalJournalEntryId,
        expectedDebitLedgerId: recoverableLedgerId,
        expectedCreditLedgerId: receivingLedgerId,
        expectedAmount: amount,
        expectedReversalOfId: row.journalEntryId,
      });
    }
    if (status === 'POSTED' && parentFsId) {
      const prev = postedRecoverySumBySettlement.get(parentFsId) ?? ZERO_DEC;
      postedRecoverySumBySettlement.set(parentFsId, prev.plus(amount));
    }
  }

  // Phase 5E-C2-C4 (M-01): Reconcile FinalSettlement recoverableCollectedAmount and recoverableWrittenOffAmount
  for (const fs of finalSettlements) {
    const fsId = String(fs.id);
    const recordedCollected = asOptionalDecimal(fs.recoverableCollectedAmount) ?? ZERO_DEC;
    const expectedCollected = postedRecoverySumBySettlement.get(fsId) ?? ZERO_DEC;
    if (!recordedCollected.equals(expectedCollected)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${fsId}").recoverableCollectedAmount (${recordedCollected.toFixed(4)}) does not match SUM(POSTED EmployeeRecoveryReceipt.amount) (${expectedCollected.toFixed(4)}).`,
        422
      );
    }
    const recordedWrittenOff = asOptionalDecimal(fs.recoverableWrittenOffAmount) ?? ZERO_DEC;
    const expectedWrittenOff = approvedWriteOffSumBySettlement.get(fsId) ?? ZERO_DEC;
    if (!recordedWrittenOff.equals(expectedWrittenOff)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `FinalSettlement("${fsId}").recoverableWrittenOffAmount (${recordedWrittenOff.toFixed(4)}) does not match SUM(APPROVED FinalSettlementWriteOff.amount) (${expectedWrittenOff.toFixed(4)}).`,
        422
      );
    }
  }

  // Phase 5E-B2-A: EmployeeAdvanceAllocation CHECK constraints (all 7) & cross-table invariants
  const VALID_ALLOCATION_STATUSES = new Set([
    'DRAFT',
    'APPROVED',
    'PARTIALLY_RECOVERED',
    'RECOVERED',
    'RELEASED',
    'VOIDED',
  ]);
  const indexRowsById = (modelName: string): Map<string, Record<string, unknown>> => {
    const map = new Map<string, Record<string, unknown>>();
    for (const r of hydratedRowsByModel.get(modelName) ?? []) {
      if (typeof r.id === 'string') {
        map.set(r.id, r);
      }
    }
    return map;
  };

  const employeesById =
    employeeAdvanceAllocations.length > 0 ? indexRowsById('Employee') : new Map<string, Record<string, unknown>>();
  const paymentVouchersById =
    employeeAdvanceAllocations.length > 0
      ? indexRowsById('PaymentVoucher')
      : new Map<string, Record<string, unknown>>();
  const paymentVoucherLinesById =
    employeeAdvanceAllocations.length > 0
      ? indexRowsById('PaymentVoucherLine')
      : new Map<string, Record<string, unknown>>();
  const accountLedgersById =
    employeeAdvanceAllocations.length > 0
      ? indexRowsById('AccountLedger')
      : new Map<string, Record<string, unknown>>();
  const allocationsById =
    employeeAdvanceAllocations.length > 0
      ? indexRowsById('EmployeeAdvanceAllocation')
      : new Map<string, Record<string, unknown>>();

  const activeAllocatedByVoucher = new Map<string, Prisma.Decimal>();
  const activeAllocatedByLine = new Map<string, Prisma.Decimal>();

  for (const row of employeeAdvanceAllocations) {
    const id = String(row.id);
    const companyId = String(row.companyId ?? '');
    const status = String(row.status ?? 'DRAFT');

    if (!VALID_ALLOCATION_STATUSES.has(status)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") has invalid status "${status}".`,
        422
      );
    }

    const allocatedAmount = asOptionalDecimal(row.allocatedAmount);
    const recoveredAmount = asOptionalDecimal(row.recoveredAmount);
    const remainingAmount = asOptionalDecimal(row.remainingAmount);

    // 1. EmployeeAdvanceAllocation_amounts_chk
    if (
      allocatedAmount === null ||
      recoveredAmount === null ||
      allocatedAmount.lte(ZERO_DEC) ||
      recoveredAmount.lt(ZERO_DEC) ||
      recoveredAmount.gt(allocatedAmount)
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") violates amounts constraint: allocatedAmount > 0 and 0 <= recoveredAmount <= allocatedAmount (EmployeeAdvanceAllocation_amounts_chk).`,
        422
      );
    }

    // 2. EmployeeAdvanceAllocation_remaining_math_chk
    if (
      remainingAmount === null ||
      remainingAmount.lt(ZERO_DEC) ||
      !remainingAmount.eq(allocatedAmount.sub(recoveredAmount))
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") violates remaining math constraint: remainingAmount must equal allocatedAmount - recoveredAmount and be >= 0 (EmployeeAdvanceAllocation_remaining_math_chk).`,
        422
      );
    }

    // 3. EmployeeAdvanceAllocation_four_eyes_chk
    const createdByUserId = typeof row.createdByUserId === 'string' ? row.createdByUserId : null;
    const approvedByUserId = typeof row.approvedByUserId === 'string' ? row.approvedByUserId : null;
    if (approvedByUserId !== null && createdByUserId === approvedByUserId) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") violates four-eyes separation: createdByUserId must differ from approvedByUserId (EmployeeAdvanceAllocation_four_eyes_chk).`,
        422
      );
    }

    // 4. EmployeeAdvanceAllocation_approved_actor_chk
    const approvedAt = asOptionalDate(row.approvedAt);
    if (
      (status === 'APPROVED' || status === 'PARTIALLY_RECOVERED' || status === 'RECOVERED') &&
      (approvedByUserId === null || approvedAt === null)
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") in status ${status} requires approvedByUserId and approvedAt (EmployeeAdvanceAllocation_approved_actor_chk).`,
        422
      );
    }

    // 5. EmployeeAdvanceAllocation_recovered_state_chk
    if (status === 'RECOVERED') {
      if (!recoveredAmount.eq(allocatedAmount) || !remainingAmount.eq(ZERO_DEC)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}") in status RECOVERED requires recoveredAmount = allocatedAmount and remainingAmount = 0 (EmployeeAdvanceAllocation_recovered_state_chk).`,
          422
        );
      }
    } else if (status === 'PARTIALLY_RECOVERED') {
      if (recoveredAmount.lte(ZERO_DEC) || recoveredAmount.gte(allocatedAmount)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}") in status PARTIALLY_RECOVERED requires 0 < recoveredAmount < allocatedAmount (EmployeeAdvanceAllocation_recovered_state_chk).`,
          422
        );
      }
    } else if (!recoveredAmount.eq(ZERO_DEC)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}") in status ${status} requires recoveredAmount = 0 (EmployeeAdvanceAllocation_recovered_state_chk).`,
        422
      );
    }

    // 6. EmployeeAdvanceAllocation_released_actor_chk
    if (status === 'RELEASED') {
      const releasedByUserId = typeof row.releasedByUserId === 'string' ? row.releasedByUserId : null;
      const releasedAt = asOptionalDate(row.releasedAt);
      const releaseReason = typeof row.releaseReason === 'string' ? row.releaseReason.trim() : '';
      if (releasedByUserId === null || releasedAt === null || releaseReason.length === 0) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}") in status RELEASED requires releasedByUserId, releasedAt, and non-empty releaseReason (EmployeeAdvanceAllocation_released_actor_chk).`,
          422
        );
      }
    }

    // 7. EmployeeAdvanceAllocation_voided_actor_chk (voidedByUserId is nullable per migration)
    if (status === 'VOIDED') {
      const voidedAt = asOptionalDate(row.voidedAt);
      const voidReason = typeof row.voidReason === 'string' ? row.voidReason.trim() : '';
      if (voidedAt === null || voidReason.length === 0) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}") in status VOIDED requires voidedAt and non-empty voidReason (EmployeeAdvanceAllocation_voided_actor_chk).`,
          422
        );
      }
    }

    // Cross-table tenant & referential consistency
    const employeeId = typeof row.employeeId === 'string' ? row.employeeId : '';
    const employee = employeesById.get(employeeId);
    if (!employee || String(employee.companyId ?? '') !== companyId) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `EmployeeAdvanceAllocation("${id}").employeeId("${employeeId}") must exist in company "${companyId}".`,
        422
      );
    }

    const paymentVoucherId = typeof row.paymentVoucherId === 'string' ? row.paymentVoucherId : '';
    const voucher = paymentVouchersById.get(paymentVoucherId);
    if (!voucher || String(voucher.companyId ?? '') !== companyId) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `EmployeeAdvanceAllocation("${id}").paymentVoucherId("${paymentVoucherId}") must exist in company "${companyId}".`,
        422
      );
    }

    const advanceLedgerId = typeof row.advanceLedgerId === 'string' ? row.advanceLedgerId : '';
    const advanceLedger = accountLedgersById.get(advanceLedgerId);
    if (!advanceLedger || String(advanceLedger.companyId ?? '') !== companyId) {
      throw new RestoreValidationError(
        'FOREIGN_KEY_VIOLATION',
        `EmployeeAdvanceAllocation("${id}").advanceLedgerId("${advanceLedgerId}") must exist in company "${companyId}".`,
        422
      );
    }

    const allocCurrency =
      row.currency === null || row.currency === undefined
        ? 'USD'
        : typeof row.currency === 'string'
          ? row.currency.trim().toUpperCase()
          : '';
    if (!allocCurrency) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}").currency must be a valid non-empty currency code.`,
        422
      );
    }
    if (
      typeof voucher.currency === 'string' &&
      voucher.currency.trim().toUpperCase() !== allocCurrency
    ) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `EmployeeAdvanceAllocation("${id}").currency("${allocCurrency}") must match PaymentVoucher("${paymentVoucherId}").currency("${voucher.currency}").`,
        422
      );
    }

    const paymentVoucherLineId =
      typeof row.paymentVoucherLineId === 'string' ? row.paymentVoucherLineId : null;
    if (paymentVoucherLineId !== null) {
      const line = paymentVoucherLinesById.get(paymentVoucherLineId);
      if (!line || String(line.companyId ?? '') !== companyId) {
        throw new RestoreValidationError(
          'FOREIGN_KEY_VIOLATION',
          `EmployeeAdvanceAllocation("${id}").paymentVoucherLineId("${paymentVoucherLineId}") must exist in company "${companyId}".`,
          422
        );
      }
      if (String(line.paymentVoucherId ?? '') !== paymentVoucherId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}").paymentVoucherLineId("${paymentVoucherLineId}") belongs to PaymentVoucher("${String(line.paymentVoucherId)}"), not "${paymentVoucherId}".`,
          422
        );
      }
      const expectedLineLedgerId =
        typeof line.advanceLedgerId === 'string'
          ? line.advanceLedgerId
          : typeof line.ledgerId === 'string'
            ? line.ledgerId
            : null;
      if (expectedLineLedgerId !== null && advanceLedgerId !== expectedLineLedgerId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}").advanceLedgerId("${advanceLedgerId}") does not match PaymentVoucherLine("${paymentVoucherLineId}") ledger "${expectedLineLedgerId}".`,
          422
        );
      }
      if (ACTIVE_ADVANCE_ALLOCATION_STATUSES.has(status)) {
        const prev = activeAllocatedByLine.get(paymentVoucherLineId) ?? ZERO_DEC;
        activeAllocatedByLine.set(paymentVoucherLineId, prev.add(allocatedAmount));
      }
    } else {
      const expectedVoucherLedgerId =
        typeof voucher.advanceLedgerId === 'string'
          ? voucher.advanceLedgerId
          : typeof voucher.paidToLedgerId === 'string'
            ? voucher.paidToLedgerId
            : null;
      if (expectedVoucherLedgerId === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}") has null paymentVoucherLineId, but PaymentVoucher("${paymentVoucherId}") has no explicit header advanceLedgerId or paidToLedgerId.`,
          422
        );
      }
      if (advanceLedgerId !== expectedVoucherLedgerId) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `EmployeeAdvanceAllocation("${id}").advanceLedgerId("${advanceLedgerId}") does not match PaymentVoucher("${paymentVoucherId}") ledger "${expectedVoucherLedgerId}".`,
          422
        );
      }
    }

    if (ACTIVE_ADVANCE_ALLOCATION_STATUSES.has(status)) {
      const prev = activeAllocatedByVoucher.get(paymentVoucherId) ?? ZERO_DEC;
      activeAllocatedByVoucher.set(paymentVoucherId, prev.add(allocatedAmount));
    }
  }

  // Capacity checks: active allocations cannot exceed PaymentVoucherLine.amount or PaymentVoucher.amount
  for (const [lineId, totalAllocated] of activeAllocatedByLine.entries()) {
    const line = paymentVoucherLinesById.get(lineId);
    const lineAmount = line ? asOptionalDecimal(line.amount) : null;
    if (lineAmount !== null && totalAllocated.gt(lineAmount)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Active EmployeeAdvanceAllocation total (${totalAllocated.toFixed(4)}) exceeds PaymentVoucherLine("${lineId}").amount (${lineAmount.toFixed(4)}).`,
        422
      );
    }
  }

  for (const [voucherId, totalAllocated] of activeAllocatedByVoucher.entries()) {
    const voucher = paymentVouchersById.get(voucherId);
    const voucherAmount = voucher ? asOptionalDecimal(voucher.amount) : null;
    if (voucherAmount !== null && totalAllocated.gt(voucherAmount)) {
      throw new RestoreValidationError(
        'INVALID_FIELD_VALUE',
        `Active EmployeeAdvanceAllocation total (${totalAllocated.toFixed(4)}) exceeds PaymentVoucher("${voucherId}").amount (${voucherAmount.toFixed(4)}).`,
        422
      );
    }
  }

  // Phase 5E-B2-A: FinalSettlementAdvanceRecovery.advanceAllocationId consistency (legacy null preserved)
  const advanceRecoveriesWithAllocation = (
    hydratedRowsByModel.get('FinalSettlementAdvanceRecovery') ?? []
  ).filter((r) => r.advanceAllocationId !== null && r.advanceAllocationId !== undefined);

  if (advanceRecoveriesWithAllocation.length > 0) {
    const RECOVERABLE_ALLOCATION_STATUSES = new Set([
      'APPROVED',
      'PARTIALLY_RECOVERED',
      'RECOVERED',
    ]);
    const finalSettlementsById = indexRowsById('FinalSettlement');
    const activeRecoveredByAllocation = new Map<string, Prisma.Decimal>();

    for (const rec of advanceRecoveriesWithAllocation) {
      const recId = String(rec.id);
      const allocId = typeof rec.advanceAllocationId === 'string' ? rec.advanceAllocationId : '';
      const alloc = allocationsById.get(allocId);
      if (!alloc) {
        throw new RestoreValidationError(
          'FOREIGN_KEY_VIOLATION',
          `FinalSettlementAdvanceRecovery("${recId}").advanceAllocationId("${allocId}") references missing EmployeeAdvanceAllocation.`,
          422
        );
      }
      if (String(alloc.companyId ?? '') !== String(rec.companyId ?? '')) {
        throw new RestoreValidationError(
          'FOREIGN_KEY_VIOLATION',
          `FinalSettlementAdvanceRecovery("${recId}").companyId must match EmployeeAdvanceAllocation("${allocId}").companyId.`,
          422
        );
      }
      if (String(alloc.paymentVoucherId ?? '') !== String(rec.paymentVoucherId ?? '')) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}").paymentVoucherId must match EmployeeAdvanceAllocation("${allocId}").paymentVoucherId.`,
          422
        );
      }
      if (String(alloc.advanceLedgerId ?? '') !== String(rec.advanceLedgerId ?? '')) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}").advanceLedgerId must match EmployeeAdvanceAllocation("${allocId}").advanceLedgerId.`,
          422
        );
      }
      const parentSettlementId =
        typeof rec.finalSettlementId === 'string' ? rec.finalSettlementId : '';
      const parentSettlement = finalSettlementsById.get(parentSettlementId);
      if (
        parentSettlement &&
        String(parentSettlement.employeeId ?? '') !== String(alloc.employeeId ?? '')
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}") references EmployeeAdvanceAllocation("${allocId}") for employee "${String(alloc.employeeId)}", which does not match FinalSettlement("${parentSettlementId}").employeeId("${String(parentSettlement.employeeId)}").`,
          422
        );
      }

      // Active settlement lifecycle rule matches FinalSettlement_companyId_employeeId_active_key
      const parentStatus = parentSettlement ? String(parentSettlement.status ?? 'DRAFT') : '';
      const isActiveSettlement = parentStatus !== 'CANCELLED' && parentStatus !== 'REVERSED';
      if (!isActiveSettlement) {
        continue;
      }

      const allocStatus = String(alloc.status ?? 'DRAFT');
      if (!RECOVERABLE_ALLOCATION_STATUSES.has(allocStatus)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}") cannot reference EmployeeAdvanceAllocation("${allocId}") in status ${allocStatus}; allowed statuses for active recoveries are APPROVED, PARTIALLY_RECOVERED, or RECOVERED.`,
          422
        );
      }

      const recoveryAmount = asOptionalDecimal(rec.recoveryAmount);
      const allocAllocatedAmount = asOptionalDecimal(alloc.allocatedAmount);
      if (recoveryAmount === null || allocAllocatedAmount === null) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}") and EmployeeAdvanceAllocation("${allocId}") must have valid recoveryAmount and allocatedAmount.`,
          422
        );
      }
      if (recoveryAmount.gt(allocAllocatedAmount)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `FinalSettlementAdvanceRecovery("${recId}").recoveryAmount (${recoveryAmount.toFixed(4)}) exceeds EmployeeAdvanceAllocation("${allocId}").allocatedAmount (${allocAllocatedAmount.toFixed(4)}).`,
          422
        );
      }

      const prevRecovered = activeRecoveredByAllocation.get(allocId) ?? ZERO_DEC;
      activeRecoveredByAllocation.set(allocId, prevRecovered.add(recoveryAmount));
    }

    for (const [allocId, totalRecovered] of activeRecoveredByAllocation.entries()) {
      const alloc = allocationsById.get(allocId);
      const allocAllocatedAmount = alloc ? asOptionalDecimal(alloc.allocatedAmount) : null;
      if (allocAllocatedAmount !== null && totalRecovered.gt(allocAllocatedAmount)) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Cumulative active FinalSettlementAdvanceRecovery total (${totalRecovered.toFixed(4)}) exceeds EmployeeAdvanceAllocation("${allocId}").allocatedAmount (${allocAllocatedAmount.toFixed(4)}).`,
          422
        );
      }
      const allocStatus = alloc ? String(alloc.status ?? 'DRAFT') : '';
      if (
        allocStatus === 'RECOVERED' &&
        allocAllocatedAmount !== null &&
        !totalRecovered.eq(allocAllocatedAmount)
      ) {
        throw new RestoreValidationError(
          'INVALID_FIELD_VALUE',
          `Cumulative active FinalSettlementAdvanceRecovery total (${totalRecovered.toFixed(4)}) for RECOVERED EmployeeAdvanceAllocation("${allocId}") must equal allocatedAmount (${allocAllocatedAmount.toFixed(4)}).`,
          422
        );
      }
    }
  }
}

function resolveBrandingExtension(mimeType: unknown): string | null {
  if (typeof mimeType !== 'string') return null;
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  if (clean === 'image/png') return 'png';
  if (clean === 'image/jpeg' || clean === 'image/jpg' || clean === 'image/pjpeg') return 'jpg';
  if (clean === 'image/webp') return 'webp';
  return null;
}

function assertNoResidualSecretRefs(modelName: string, rows: Record<string, unknown>[]): void {
  const inspectValue = (val: unknown, pathLabel: string): void => {
    if (typeof val === 'string') {
      if (val.includes(BACKUP_SECRET_REF_PREFIX)) {
        throw new RestoreValidationError(
          'SECRET_VALIDATION_FAILED',
          `Unresolved portable bank secret reference remained at ${pathLabel}.`
        );
      }
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        inspectValue(val[i], `${pathLabel}[${i}]`);
      }
      return;
    }
    if (val && typeof val === 'object' && !(val instanceof Date) && !(val instanceof Prisma.Decimal)) {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        inspectValue(v, `${pathLabel}.${k}`);
      }
    }
  };

  for (let i = 0; i < rows.length; i += 1) {
    inspectValue(rows[i], `${modelName}[${i}]`);
  }
}

export class RestoreValidatorService {
  /**
   * Validates an archive completely and immediately releases all in-memory row and file buffers,
   * returning only the lightweight `RestoreValidationSummary`. Used by `restoreExistingCompany()`
   * before running the mandatory pre-restore safety backup so large restore bundles are never
   * retained in RAM during safety backup creation.
   */
  static async validateArchiveSummaryOnly(params: {
    archivePath: string;
    passphrase: string;
    expectedCompanyId?: string;
    requireActiveSuperAdmin?: boolean;
    limits?: Partial<BackupArchiveLimits>;
  }): Promise<RestoreValidationSummary> {
    const bundle = await this.validateAndParseArchive(params);
    try {
      return bundle.summary;
    } finally {
      bundle.dispose();
    }
  }

  /**
   * Cryptographically verifies, parses, and validates an entire `.coreerp-backup` archive
   * completely in memory without executing SQL or writing any files to disk.
   */
  static async validateAndParseArchive(params: {
    archivePath: string;
    passphrase: string;
    expectedCompanyId?: string;
    requireActiveSuperAdmin?: boolean;
    limits?: Partial<BackupArchiveLimits>;
  }): Promise<ValidatedRestoreBundle> {
    let verifyResult;
    try {
      verifyResult = await BackupCryptoService.verifyArchive({
        archivePath: params.archivePath,
        passphrase: params.passphrase,
        expectedCompanyId: params.expectedCompanyId,
        limits: params.limits,
        collectEntries: true,
      });
    } catch (err) {
      if (err instanceof BackupCryptoError) {
        if (err.code === 'AUTH_FAILED') {
          throw new RestoreValidationError('AUTH_FAILED', err.message, 401);
        }
        if (
          err.statusCode === 403 &&
          (err.code === 'MANIFEST_MISMATCH' ||
            err.code === 'INVALID_ENTRY_PATH' ||
            err.message.toLowerCase().includes('different company'))
        ) {
          throw new RestoreValidationError('COMPANY_MISMATCH', err.message, 403);
        }
        throw new RestoreValidationError('INVALID_ARCHIVE', err.message, err.statusCode);
      }
      throw err;
    }

    const { header, manifest, archiveSha256, entries } = verifyResult;
    if (!entries) {
      throw new RestoreValidationError(
        'INVALID_ARCHIVE',
        'Verified archive did not return decrypted entries.'
      );
    }

    const transferredFiles: ValidatedRestoreFile[] = [];
    const disposeEntries = () => {
      for (const entry of entries.values()) {
        entry.content.fill(0);
      }
      entries.clear();
    };
    const disposeTransferredFiles = () => {
      for (const f of transferredFiles) {
        f.content.fill(0);
      }
      transferredFiles.length = 0;
    };

    try {
      // 1. Format & schema/migration compatibility verification
      if (header.format !== BACKUP_ARCHIVE_FORMAT || manifest.format !== BACKUP_ARCHIVE_FORMAT) {
        throw new RestoreValidationError(
          'INVALID_ARCHIVE',
          `Unsupported backup archive format "${header.format}".`
        );
      }
      if (header.version !== BACKUP_ARCHIVE_VERSION || manifest.version !== BACKUP_ARCHIVE_VERSION) {
        throw new RestoreValidationError(
          'INCOMPATIBLE_SCHEMA',
          `Unsupported backup archive format version "${header.version}".`,
          422
        );
      }
      if (
        manifest.schemaVersion !== CURRENT_BACKUP_SCHEMA_VERSION ||
        header.schemaVersion !== CURRENT_BACKUP_SCHEMA_VERSION
      ) {
        throw new RestoreValidationError(
          'INCOMPATIBLE_SCHEMA',
          `Incompatible backup schema version "${manifest.schemaVersion}". Current instance requires "${CURRENT_BACKUP_SCHEMA_VERSION}".`,
          422,
          {
            archiveSchemaVersion: manifest.schemaVersion,
            expectedSchemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
          }
        );
      }
      if (
        manifest.migrationCount !== CURRENT_BACKUP_MIGRATION_COUNT ||
        header.migrationCount !== CURRENT_BACKUP_MIGRATION_COUNT
      ) {
        throw new RestoreValidationError(
          'INCOMPATIBLE_MIGRATION',
          `Incompatible migration count (${manifest.migrationCount}). Current instance requires ${CURRENT_BACKUP_MIGRATION_COUNT} applied migrations.`,
          422,
          {
            archiveMigrationCount: manifest.migrationCount,
            expectedMigrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
          }
        );
      }

      const companyId = manifest.companyId;
      if (!UUID_REGEX.test(companyId)) {
        throw new RestoreValidationError(
          'INVALID_ARCHIVE',
          `Invalid companyId "${companyId}" in backup manifest.`
        );
      }
      if (params.expectedCompanyId && companyId !== params.expectedCompanyId) {
        throw new RestoreValidationError(
          'COMPANY_MISMATCH',
          `Backup archive belongs to company "${companyId}", not expected company "${params.expectedCompanyId}".`,
          403
        );
      }

      // 2. Verify strict exclusion of global & ephemeral device models and exact 47-model coverage
      const excludedGlobalNames = new Set(EXCLUDED_GLOBAL_MODELS.map((m) => m.modelName));
      const excludedEphemeralNames = new Set(
        EXCLUDED_EPHEMERAL_COMPANY_MODELS.map((m) => m.modelName)
      );
      for (const entryPath of entries.keys()) {
        if (entryPath.startsWith('db/')) {
          const modelName = entryPath.slice(3, -'.ndjson'.length);
          if (excludedGlobalNames.has(modelName)) {
            throw new RestoreValidationError(
              'UNEXPECTED_MODEL',
              `Global model "${modelName}" must never be present in a company backup archive.`,
              400
            );
          }
          if (excludedEphemeralNames.has(modelName)) {
            throw new RestoreValidationError(
              'UNEXPECTED_MODEL',
              `Environment-ephemeral model "${modelName}" must never be present in a company backup archive.`,
              400
            );
          }
        }
      }

      const expectedModelNames = BACKUP_COMPANY_MODELS.map((m) => m.modelName);
      const expectedModelSet = new Set(expectedModelNames);

      for (const modelName of expectedModelNames) {
        const dbEntryPath = `db/${modelName}.ndjson`;
        if (!entries.has(dbEntryPath)) {
          throw new RestoreValidationError(
            'MISSING_MODEL',
            `Required company model entry "${dbEntryPath}" is missing from the backup archive.`,
            422
          );
        }
      }

      for (const entryPath of entries.keys()) {
        if (entryPath.startsWith('db/')) {
          const modelName = entryPath.slice(3, -'.ndjson'.length);
          if (!expectedModelSet.has(modelName)) {
            throw new RestoreValidationError(
              'UNEXPECTED_MODEL',
              `Unexpected database entry "${entryPath}" is not a supported company-scoped model.`,
              422
            );
          }
        }
      }

      // 3. Parse portable bank secrets payload (in-memory only)
      const secretsEntry = entries.get('secrets/bank-secrets.json');
      if (!secretsEntry) {
        throw new RestoreValidationError(
          'SECRET_VALIDATION_FAILED',
          'Backup archive is missing required "secrets/bank-secrets.json" entry.',
          422
        );
      }

      let secretsPayload: PortableBankSecretsPayload;
      try {
        secretsPayload = JSON.parse(
          secretsEntry.content.toString('utf8')
        ) as PortableBankSecretsPayload;
      } catch {
        throw new RestoreValidationError(
          'SECRET_VALIDATION_FAILED',
          'Corrupted JSON in encrypted "secrets/bank-secrets.json" entry.'
        );
      }

      if (
        !secretsPayload ||
        secretsPayload.version !== 1 ||
        secretsPayload.companyId !== companyId ||
        typeof secretsPayload.secrets !== 'object' ||
        secretsPayload.secrets === null
      ) {
        throw new RestoreValidationError(
          'SECRET_VALIDATION_FAILED',
          'Invalid or cross-company "secrets/bank-secrets.json" payload.'
        );
      }

      // 4. Parse NDJSON, re-encrypt bank secrets under current BANK_ENCRYPTION_KEY, hydrate & validate
      const hydratedRowsByModel = new Map<string, Record<string, unknown>[]>();
      const primaryKeySetsByModel = new Map<string, Set<string>>();
      const validatedTableCounts: Record<string, number> = {};
      const warnings: string[] = [];
      let strippedHostBackupHistoryRows = 0;

      for (const descriptor of BACKUP_COMPANY_MODELS) {
        const dbEntryPath = `db/${descriptor.modelName}.ndjson`;
        const entry = entries.get(dbEntryPath)!;
        let rawRows = parseNdjsonStrict(descriptor.modelName, entry.content);
        // Zero and release raw NDJSON buffer immediately after parsing to bound peak memory
        entry.content.fill(0);
        entries.delete(dbEntryPath);

        const declaredCount = manifest.tableCounts[descriptor.modelName];
        if (typeof declaredCount === 'number' && declaredCount !== rawRows.length) {
          throw new RestoreValidationError(
            'CORRUPT_NDJSON',
            `Row count mismatch for ${descriptor.modelName}: manifest declared ${declaredCount}, found ${rawRows.length}.`
          );
        }

        // Never restore host-local BACKUP_HISTORY_V1 as portable company data
        if (descriptor.modelName === 'CompanySetting') {
          const beforeLen = rawRows.length;
          rawRows = rawRows.filter((row) => row.key !== BACKUP_HISTORY_SETTING_KEY);
          strippedHostBackupHistoryRows = beforeLen - rawRows.length;
          if (strippedHostBackupHistoryRows > 0) {
            warnings.push(
              `Excluded ${strippedHostBackupHistoryRows} host-local ${BACKUP_HISTORY_SETTING_KEY} record(s) from portable restore data.`
            );
          }
        }

        // Re-encrypt portable bank secret placeholders under current instance's BANK_ENCRYPTION_KEY
        let reencryptedRows: Record<string, unknown>[];
        try {
          reencryptedRows = BackupSecretBridge.reencryptModelRowsForTarget(
            descriptor.modelName,
            rawRows,
            secretsPayload
          );
        } catch (err) {
          if (err instanceof BackupSecretBridgeError) {
            throw new RestoreValidationError('SECRET_VALIDATION_FAILED', err.message, err.statusCode);
          }
          throw err;
        }

        // Verify zero residual secret placeholders survived re-encryption
        assertNoResidualSecretRefs(descriptor.modelName, reencryptedRows);

        const modelMeta = getDmmfModelMeta(descriptor.modelName);
        const pkSet = new Set<string>();
        const uniqueValueMaps = modelMeta.uniqueConstraints.map(() => new Set<string>());
        const hydratedRows: Record<string, unknown>[] = [];

        for (let i = 0; i < reencryptedRows.length; i += 1) {
          const row = hydrateAndValidateRow(modelMeta, reencryptedRows[i], i);

          // Strict company isolation verification
          if (descriptor.scope === 'company_root') {
            if (row.id !== companyId) {
              throw new RestoreValidationError(
                'COMPANY_ISOLATION_VIOLATION',
                `Company row id "${String(row.id)}" does not match archive companyId "${companyId}".`,
                403
              );
            }
          } else if (descriptor.scope === 'direct_company_id') {
            if (row.companyId !== companyId) {
              throw new RestoreValidationError(
                'COMPANY_ISOLATION_VIOLATION',
                `${descriptor.modelName} row "${String(row.id)}" belongs to company "${String(row.companyId)}" instead of "${companyId}".`,
                403
              );
            }
          }

          // Primary key uniqueness check
          const pkVal = typeof row.id === 'string' ? row.id : '';
          if (!pkVal) {
            throw new RestoreValidationError(
              'INVALID_FIELD_VALUE',
              `${descriptor.modelName} row #${i + 1} is missing a valid string primary key "id".`
            );
          }
          if (pkSet.has(pkVal)) {
            throw new RestoreValidationError(
              'DUPLICATE_ID',
              `Duplicate primary key "${pkVal}" detected in ${descriptor.modelName}.`,
              409
            );
          }
          pkSet.add(pkVal);

          // Single & composite unique constraint checks (PostgreSQL treats NULLs as distinct)
          for (let uIdx = 0; uIdx < modelMeta.uniqueConstraints.length; uIdx += 1) {
            const fields = modelMeta.uniqueConstraints[uIdx];
            const values = fields.map((f) => row[f]);
            if (values.some((v) => v === null || v === undefined)) {
              continue;
            }
            const tupleKey = JSON.stringify(
              values.map((v) =>
                v instanceof Date
                  ? v.toISOString()
                  : v instanceof Prisma.Decimal
                    ? v.toFixed()
                    : v
              )
            );
            if (uniqueValueMaps[uIdx].has(tupleKey)) {
              throw new RestoreValidationError(
                'UNIQUE_CONSTRAINT_VIOLATION',
                `Duplicate unique key (${fields.join(', ')}) detected in ${descriptor.modelName}.`,
                409
              );
            }
            uniqueValueMaps[uIdx].add(tupleKey);
          }

          hydratedRows.push(row);
        }

        // Detect cycles & enforce strict parent-before-child order on self-referencing models
        if (descriptor.modelName === 'AccountGroup') {
          detectSelfReferenceCycle('AccountGroup', hydratedRows, 'id', 'parentGroupId');
        } else if (descriptor.modelName === 'JournalEntry') {
          detectSelfReferenceCycle('JournalEntry', hydratedRows, 'id', 'reversalOfId');
        } else if (descriptor.modelName === 'Employee') {
          detectSelfReferenceCycle('Employee', hydratedRows, 'id', 'previousEmployeeId');
        }

        const orderedRows =
          descriptor.modelName === 'AccountGroup'
            ? sortSelfReferencingRows(hydratedRows, 'id', 'parentGroupId')
            : descriptor.modelName === 'JournalEntry'
              ? sortSelfReferencingRows(hydratedRows, 'id', 'reversalOfId')
              : descriptor.modelName === 'Employee'
                ? sortSelfReferencingRows(hydratedRows, 'id', 'previousEmployeeId')
                : hydratedRows;

        hydratedRowsByModel.set(descriptor.modelName, orderedRows);
        primaryKeySetsByModel.set(descriptor.modelName, pkSet);
        validatedTableCounts[descriptor.modelName] = orderedRows.length;
      }

      // 5. Verify exact Company root record & active SuperAdmin requirement
      const companyRows = hydratedRowsByModel.get('Company') || [];
      if (companyRows.length !== 1) {
        throw new RestoreValidationError(
          'INVALID_ARCHIVE',
          `Backup archive must contain exactly 1 Company record; found ${companyRows.length}.`
        );
      }
      const companyRecord = companyRows[0];
      const companyCode = String(companyRecord.code || manifest.companyCode);
      const companyName = String(companyRecord.name || manifest.companyName);

      const userRows = hydratedRowsByModel.get('User') || [];
      const activeSuperAdminCount = userRows.filter(
        (u) => u.role === 'SUPER_ADMIN' && u.isActive === true
      ).length;
      if (params.requireActiveSuperAdmin && activeSuperAdminCount < 1) {
        throw new RestoreValidationError(
          'MISSING_SUPER_ADMIN',
          'Backup archive contains no active SUPER_ADMIN user; refusing recovery to prevent system lockout.',
          422
        );
      }

      // 6. Full cross-model Foreign-Key & Logical-Reference Integrity Check
      for (const descriptor of BACKUP_COMPANY_MODELS) {
        const modelMeta = getDmmfModelMeta(descriptor.modelName);
        const rows = hydratedRowsByModel.get(descriptor.modelName) || [];

        for (const row of rows) {
          // Verify all Prisma DMMF foreign keys
          for (const fk of modelMeta.foreignKeys) {
            const targetPks = primaryKeySetsByModel.get(fk.toModel);
            // Single-column FK (the dominant case) or composite (id, companyId)
            const idFieldIndex = fk.toFields.indexOf('id');
            const fkField =
              idFieldIndex >= 0 ? fk.fromFields[idFieldIndex] : fk.fromFields[0];
            const fkValue = row[fkField];
            if (fkValue === null || fkValue === undefined) {
              if (fk.isRequired) {
                throw new RestoreValidationError(
                  'FOREIGN_KEY_VIOLATION',
                  `Required foreign key ${descriptor.modelName}.${fkField} -> ${fk.toModel} is null on row "${String(row.id)}".`,
                  422
                );
              }
              continue;
            }
            if (typeof fkValue !== 'string' || !targetPks || !targetPks.has(fkValue)) {
              throw new RestoreValidationError(
                'FOREIGN_KEY_VIOLATION',
                `Broken foreign key in ${descriptor.modelName}("${String(row.id)}").${fkField} -> ${fk.toModel}("${String(fkValue)}").`,
                422
              );
            }
          }

          // Additional logical UUID links not backed by a Prisma FK constraint
          if (descriptor.modelName === 'JournalEntry' && typeof row.reversalOfId === 'string') {
            const jeIds = primaryKeySetsByModel.get('JournalEntry')!;
            if (!jeIds.has(row.reversalOfId)) {
              throw new RestoreValidationError(
                'FOREIGN_KEY_VIOLATION',
                `JournalEntry("${String(row.id)}").reversalOfId references missing JournalEntry "${row.reversalOfId}".`,
                422
              );
            }
          }
          if (descriptor.modelName === 'Quotation' && typeof row.convertedToInvoiceId === 'string') {
            const invIds = primaryKeySetsByModel.get('Invoice')!;
            if (!invIds.has(row.convertedToInvoiceId)) {
              throw new RestoreValidationError(
                'FOREIGN_KEY_VIOLATION',
                `Quotation("${String(row.id)}").convertedToInvoiceId references missing Invoice "${row.convertedToInvoiceId}".`,
                422
              );
            }
          }
          if (descriptor.modelName === 'AccountLedger' && typeof row.employeeId === 'string') {
            const empIds = primaryKeySetsByModel.get('Employee')!;
            if (!empIds.has(row.employeeId)) {
              throw new RestoreValidationError(
                'FOREIGN_KEY_VIOLATION',
                `AccountLedger("${String(row.id)}").employeeId references missing Employee "${row.employeeId}".`,
                422
              );
            }
          }
        }
      }

      // 6b. Validate all 11 PostgreSQL partial unique indexes, 20 CHECK constraints, and overlap trigger
      validatePostgreSqlConstraints(hydratedRowsByModel);

      // 6c. Reject RolePermission privilege-escalation overrides forbidden by runtime ceiling
      const rolePermissionRows = hydratedRowsByModel.get('RolePermission') ?? [];
      for (const rp of rolePermissionRows) {
        if (rp.isGranted !== true) continue;
        const rpRole = rp.role as Role;
        const rpModule = rp.module as AppModule;
        const rpAction = rp.action as AppAction;
        if (PermissionService.isPrivilegeEscalationForbiddenForRole(rpRole, rpModule, rpAction)) {
          throw new RestoreValidationError(
            'FORBIDDEN_PRIVILEGE_ESCALATION',
            `RolePermission("${String(rp.id)}") grants forbidden privilege escalation (${rpRole} -> ${rpModule}:${rpAction}).`,
            422,
            {
              rolePermissionId: String(rp.id),
              role: rpRole,
              module: rpModule,
              action: rpAction,
            }
          );
        }
      }

      // 6d. Emit actionable non-mutating branch integrity warnings (never mutate/auto-assign)
      const branchRows = hydratedRowsByModel.get('Branch') ?? [];
      const branchById = new Map<string, Record<string, unknown>>();
      for (const branchRow of branchRows) {
        if (typeof branchRow.id === 'string') {
          branchById.set(branchRow.id, branchRow);
        }
      }

      const branchAccessRows = hydratedRowsByModel.get('UserBranchAccess') ?? [];
      const activeBranchIdsByUserId = new Map<string, Set<string>>();
      for (const accessRow of branchAccessRows) {
        if (accessRow.isActive === false) {
          continue;
        }
        const accessUserId = typeof accessRow.userId === 'string' ? accessRow.userId : '';
        const accessBranchId = typeof accessRow.branchId === 'string' ? accessRow.branchId : '';
        const targetBranch = branchById.get(accessBranchId);
        const targetBranchActive = targetBranch?.isActive === true;

        if (targetBranchActive && accessUserId) {
          let activeSet = activeBranchIdsByUserId.get(accessUserId);
          if (!activeSet) {
            activeSet = new Set<string>();
            activeBranchIdsByUserId.set(accessUserId, activeSet);
          }
          activeSet.add(accessBranchId);
        }

        if (accessRow.isPrimary === true && targetBranch && !targetBranchActive) {
          const branchLabel =
            typeof targetBranch.code === 'string' && targetBranch.code
              ? `${targetBranch.code} (${accessBranchId})`
              : accessBranchId;
          warnings.push(
            `UserBranchAccess("${String(accessRow.id)}") sets inactive Branch ${branchLabel} as primary for user "${accessUserId}"; inactive branches are excluded from runtime branch access until reassigned.`
          );
        }
      }

      for (const userRow of userRows) {
        if (userRow.role === 'BRANCH_ADMIN' && userRow.isActive === true) {
          const adminUserId = typeof userRow.id === 'string' ? userRow.id : '';
          const activeBranches = activeBranchIdsByUserId.get(adminUserId);
          if (!activeBranches || activeBranches.size === 0) {
            warnings.push(
              `Active BRANCH_ADMIN user "${adminUserId}" has zero active UserBranchAccess assignments and will fail closed at runtime until assigned an active branch.`
            );
          }
        }
      }

      // 6e. Phase 4A Accounting & Finance Branch Ownership & Cross-Entity Consistency (D3-A / D5-B)
      //     Preserves legacy/shared `branchId === null` compatibility; rejects non-null cross-company
      //     or contradictory non-null cross-branch entity links before any DB write occurs.
      const accountingBranchModels = [
        'AccountLedger',
        'CompanyBankAccount',
        'DocumentNumberSequence',
        'Customer',
        'Quotation',
        'Invoice',
        'CustomerReceipt',
        'PaymentVoucher',
        'JournalEntry',
        'JournalLine',
        'ExpenseClaim',
        'FinalSettlement',
        'EmployeeRecoveryReceipt',
      ] as const;

      for (const modelName of accountingBranchModels) {
        const modelRows = hydratedRowsByModel.get(modelName) ?? [];
        for (const r of modelRows) {
          if (r.branchId !== null && r.branchId !== undefined) {
            const bId = typeof r.branchId === 'string' ? r.branchId : '';
            const branchRec = branchById.get(bId);
            if (!branchRec) {
              throw new RestoreValidationError(
                'FOREIGN_KEY_VIOLATION',
                `${modelName}("${String(r.id)}").branchId references missing Branch "${String(r.branchId)}".`,
                422
              );
            }
            if (branchRec.companyId !== companyId) {
              throw new RestoreValidationError(
                'COMPANY_ISOLATION_VIOLATION',
                `${modelName}("${String(r.id)}").branchId references Branch "${bId}" outside company "${companyId}".`,
                403
              );
            }
          }
        }
      }

      const indexById = (modelName: string): Map<string, Record<string, unknown>> => {
        const map = new Map<string, Record<string, unknown>>();
        for (const row of hydratedRowsByModel.get(modelName) ?? []) {
          if (typeof row.id === 'string') {
            map.set(row.id, row);
          }
        }
        return map;
      };

      const ledgerById = indexById('AccountLedger');
      const bankById = indexById('CompanyBankAccount');
      const journalById = indexById('JournalEntry');
      const customerById = indexById('Customer');
      const invoiceById = indexById('Invoice');
      const receiptById = indexById('CustomerReceipt');
      const voucherById = indexById('PaymentVoucher');

      const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
      const assertBranchMatchIfBothNonNull = (
        leftLabel: string,
        leftBranchId: unknown,
        rightLabel: string,
        rightBranchId: unknown
      ): void => {
        const left = optStr(leftBranchId);
        const right = optStr(rightBranchId);
        if (left && right && left !== right) {
          throw new RestoreValidationError(
            'INVALID_FIELD_VALUE',
            `Cross-branch accounting mismatch: ${leftLabel} (branchId="${left}") conflicts with ${rightLabel} (branchId="${right}").`,
            422
          );
        }
      };

      // CompanyBankAccount <-> AccountLedger
      for (const bank of bankById.values()) {
        if (typeof bank.ledgerId === 'string') {
          const ledger = ledgerById.get(bank.ledgerId);
          if (ledger) {
            assertBranchMatchIfBothNonNull(
              `CompanyBankAccount("${String(bank.id)}")`,
              bank.branchId,
              `AccountLedger("${String(ledger.id)}")`,
              ledger.branchId
            );
          }
        }
      }

      // Customer <-> Receivable AccountLedger
      for (const customer of customerById.values()) {
        if (typeof customer.receivableLedgerId === 'string') {
          const recLedger = ledgerById.get(customer.receivableLedgerId);
          if (recLedger) {
            assertBranchMatchIfBothNonNull(
              `Customer("${String(customer.id)}")`,
              customer.branchId,
              `AccountLedger("${String(recLedger.id)}")`,
              recLedger.branchId
            );
          }
        }
      }

      // Quotation <-> Customer
      for (const quotation of hydratedRowsByModel.get('Quotation') ?? []) {
        if (typeof quotation.customerId === 'string') {
          const customer = customerById.get(quotation.customerId);
          if (customer) {
            assertBranchMatchIfBothNonNull(
              `Quotation("${String(quotation.id)}")`,
              quotation.branchId,
              `Customer("${String(customer.id)}")`,
              customer.branchId
            );
          }
        }
      }

      // Invoice <-> Customer & JournalEntry
      for (const invoice of invoiceById.values()) {
        if (typeof invoice.customerId === 'string') {
          const customer = customerById.get(invoice.customerId);
          if (customer) {
            assertBranchMatchIfBothNonNull(
              `Invoice("${String(invoice.id)}")`,
              invoice.branchId,
              `Customer("${String(customer.id)}")`,
              customer.branchId
            );
          }
        }
        if (typeof invoice.journalEntryId === 'string') {
          const je = journalById.get(invoice.journalEntryId);
          if (je) {
            assertBranchMatchIfBothNonNull(
              `Invoice("${String(invoice.id)}")`,
              invoice.branchId,
              `JournalEntry("${String(je.id)}")`,
              je.branchId
            );
          }
        }
      }

      // CustomerReceipt <-> Customer, Ledgers, JournalEntry
      for (const receipt of receiptById.values()) {
        if (typeof receipt.customerId === 'string') {
          const customer = customerById.get(receipt.customerId);
          if (customer) {
            assertBranchMatchIfBothNonNull(
              `CustomerReceipt("${String(receipt.id)}")`,
              receipt.branchId,
              `Customer("${String(customer.id)}")`,
              customer.branchId
            );
          }
        }
        if (typeof receipt.receivingLedgerId === 'string') {
          const recLedger = ledgerById.get(receipt.receivingLedgerId);
          if (recLedger) {
            assertBranchMatchIfBothNonNull(
              `CustomerReceipt("${String(receipt.id)}")`,
              receipt.branchId,
              `receiving AccountLedger("${String(recLedger.id)}")`,
              recLedger.branchId
            );
          }
        }
        if (typeof receipt.receivableLedgerId === 'string') {
          const arLedger = ledgerById.get(receipt.receivableLedgerId);
          if (arLedger) {
            assertBranchMatchIfBothNonNull(
              `CustomerReceipt("${String(receipt.id)}")`,
              receipt.branchId,
              `receivable AccountLedger("${String(arLedger.id)}")`,
              arLedger.branchId
            );
          }
        }
        if (typeof receipt.journalEntryId === 'string') {
          const je = journalById.get(receipt.journalEntryId);
          if (je) {
            assertBranchMatchIfBothNonNull(
              `CustomerReceipt("${String(receipt.id)}")`,
              receipt.branchId,
              `JournalEntry("${String(je.id)}")`,
              je.branchId
            );
          }
        }
      }

      // ReceiptAllocation <-> CustomerReceipt vs Invoice
      for (const alloc of hydratedRowsByModel.get('ReceiptAllocation') ?? []) {
        const receipt = typeof alloc.receiptId === 'string' ? receiptById.get(alloc.receiptId) : undefined;
        const invoice = typeof alloc.invoiceId === 'string' ? invoiceById.get(alloc.invoiceId) : undefined;
        if (receipt && invoice) {
          assertBranchMatchIfBothNonNull(
            `ReceiptAllocation("${String(alloc.id)}") CustomerReceipt("${String(receipt.id)}")`,
            receipt.branchId,
            `Invoice("${String(invoice.id)}")`,
            invoice.branchId
          );
        }
      }

      // JournalLine <-> JournalEntry & AccountLedger
      // Note (D5-B): When JournalEntry.branchId is null (e.g. consolidated payroll / inter-branch contra),
      // lines may legitimately carry different non-null branchIds; when JournalEntry.branchId is non-null,
      // both non-null line.branchId and non-null ledger.branchId must agree with JournalEntry.branchId.
      for (const line of hydratedRowsByModel.get('JournalLine') ?? []) {
        const je = typeof line.journalId === 'string' ? journalById.get(line.journalId) : undefined;
        const ledger = typeof line.ledgerId === 'string' ? ledgerById.get(line.ledgerId) : undefined;
        if (je) {
          assertBranchMatchIfBothNonNull(
            `JournalEntry("${String(je.id)}")`,
            je.branchId,
            `JournalLine("${String(line.id)}")`,
            line.branchId
          );
          if (ledger) {
            assertBranchMatchIfBothNonNull(
              `JournalEntry("${String(je.id)}")`,
              je.branchId,
              `AccountLedger("${String(ledger.id)}")`,
              ledger.branchId
            );
          }
        }
        if (ledger) {
          assertBranchMatchIfBothNonNull(
            `JournalLine("${String(line.id)}")`,
            line.branchId,
            `AccountLedger("${String(ledger.id)}")`,
            ledger.branchId
          );
        }
      }

      // PaymentVoucher & PaymentVoucherLine
      for (const voucher of voucherById.values()) {
        if (typeof voucher.bankAccountId === 'string') {
          const bank = bankById.get(voucher.bankAccountId);
          if (bank) {
            assertBranchMatchIfBothNonNull(
              `PaymentVoucher("${String(voucher.id)}")`,
              voucher.branchId,
              `CompanyBankAccount("${String(bank.id)}")`,
              bank.branchId
            );
          }
        }
        for (const [label, fkVal] of [
          ['paymentFromLedger', voucher.paymentFromLedgerId],
          ['paidToLedger', voucher.paidToLedgerId],
          ['advanceLedger', voucher.advanceLedgerId],
        ] as const) {
          if (typeof fkVal === 'string') {
            const ledger = ledgerById.get(fkVal);
            if (ledger) {
              assertBranchMatchIfBothNonNull(
                `PaymentVoucher("${String(voucher.id)}")`,
                voucher.branchId,
                `${label} AccountLedger("${String(ledger.id)}")`,
                ledger.branchId
              );
            }
          }
        }
        for (const [label, jeId] of [
          ['journalEntry', voucher.journalEntryId],
          ['reversalJournalEntry', voucher.reversalJournalEntryId],
        ] as const) {
          if (typeof jeId === 'string') {
            const je = journalById.get(jeId);
            if (je) {
              assertBranchMatchIfBothNonNull(
                `PaymentVoucher("${String(voucher.id)}")`,
                voucher.branchId,
                `${label} JournalEntry("${String(je.id)}")`,
                je.branchId
              );
            }
          }
        }
      }

      for (const pvLine of hydratedRowsByModel.get('PaymentVoucherLine') ?? []) {
        const voucher =
          typeof pvLine.paymentVoucherId === 'string'
            ? voucherById.get(pvLine.paymentVoucherId)
            : undefined;
        if (!voucher) continue;
        if (typeof pvLine.ledgerId === 'string') {
          const ledger = ledgerById.get(pvLine.ledgerId);
          if (ledger) {
            assertBranchMatchIfBothNonNull(
              `PaymentVoucher("${String(voucher.id)}")`,
              voucher.branchId,
              `PaymentVoucherLine("${String(pvLine.id)}") AccountLedger("${String(ledger.id)}")`,
              ledger.branchId
            );
          }
        }
        if (typeof pvLine.advanceLedgerId === 'string') {
          const advLedger = ledgerById.get(pvLine.advanceLedgerId);
          if (advLedger) {
            assertBranchMatchIfBothNonNull(
              `PaymentVoucher("${String(voucher.id)}")`,
              voucher.branchId,
              `PaymentVoucherLine("${String(pvLine.id)}") advanceLedger("${String(advLedger.id)}")`,
              advLedger.branchId
            );
          }
        }
      }

      // ExpenseClaim <-> bankAccount / bankLedger / journalEntries
      for (const claim of hydratedRowsByModel.get('ExpenseClaim') ?? []) {
        if (typeof claim.bankAccountId === 'string') {
          const bank = bankById.get(claim.bankAccountId);
          if (bank) {
            assertBranchMatchIfBothNonNull(
              `ExpenseClaim("${String(claim.id)}")`,
              claim.branchId,
              `CompanyBankAccount("${String(bank.id)}")`,
              bank.branchId
            );
          }
        }
        if (typeof claim.bankLedgerId === 'string') {
          const ledger = ledgerById.get(claim.bankLedgerId);
          if (ledger) {
            assertBranchMatchIfBothNonNull(
              `ExpenseClaim("${String(claim.id)}")`,
              claim.branchId,
              `bank AccountLedger("${String(ledger.id)}")`,
              ledger.branchId
            );
          }
        }
        for (const [label, jeId] of [
          ['journalEntry', claim.journalEntryId],
          ['paymentJournalEntry', claim.paymentJournalEntryId],
        ] as const) {
          if (typeof jeId === 'string') {
            const je = journalById.get(jeId);
            if (je) {
              assertBranchMatchIfBothNonNull(
                `ExpenseClaim("${String(claim.id)}")`,
                claim.branchId,
                `${label} JournalEntry("${String(je.id)}")`,
                je.branchId
              );
            }
          }
        }
      }

      // FinalSettlement, EmployeeRecoveryReceipt, FinalSettlementWriteOff & linked PaymentVoucher cross-branch checks (Phase 5E-C2-C3/C4 M-03)
      const finalSettlementByIdForBranch = indexById('FinalSettlement');
      for (const voucher of voucherById.values()) {
        if (typeof voucher.finalSettlementId === 'string') {
          const parentFs = finalSettlementByIdForBranch.get(voucher.finalSettlementId);
          if (parentFs) {
            assertBranchMatchIfBothNonNull(
              `PaymentVoucher("${String(voucher.id)}")`,
              voucher.branchId,
              `FinalSettlement("${String(parentFs.id)}")`,
              parentFs.branchId
            );
          }
        }
      }
      for (const fs of finalSettlementByIdForBranch.values()) {
        for (const [label, lId] of [
          ['employeePayableLedger', fs.employeePayableLedgerId],
          ['recoverableLedger', fs.recoverableLedgerId],
        ] as const) {
          if (typeof lId === 'string') {
            const ledger = ledgerById.get(lId);
            if (ledger) {
              assertBranchMatchIfBothNonNull(
                `FinalSettlement("${String(fs.id)}")`,
                fs.branchId,
                `${label} AccountLedger("${String(ledger.id)}")`,
                ledger.branchId
              );
            }
          }
        }
        for (const [label, jeId] of [
          ['journalEntry', fs.journalEntryId],
          ['reversalJournalEntry', fs.reversalJournalEntryId],
        ] as const) {
          if (typeof jeId === 'string') {
            const je = journalById.get(jeId);
            if (je) {
              assertBranchMatchIfBothNonNull(
                `FinalSettlement("${String(fs.id)}")`,
                fs.branchId,
                `${label} JournalEntry("${String(je.id)}")`,
                je.branchId
              );
            }
          }
        }
      }
      for (const rcp of hydratedRowsByModel.get('EmployeeRecoveryReceipt') ?? []) {
        if (typeof rcp.finalSettlementId === 'string') {
          const parentFs = finalSettlementByIdForBranch.get(rcp.finalSettlementId);
          if (parentFs) {
            assertBranchMatchIfBothNonNull(
              `EmployeeRecoveryReceipt("${String(rcp.id)}")`,
              rcp.branchId,
              `FinalSettlement("${String(parentFs.id)}")`,
              parentFs.branchId
            );
          }
        }
        if (typeof rcp.bankAccountId === 'string') {
          const bank = bankById.get(rcp.bankAccountId);
          if (bank) {
            assertBranchMatchIfBothNonNull(
              `EmployeeRecoveryReceipt("${String(rcp.id)}")`,
              rcp.branchId,
              `CompanyBankAccount("${String(bank.id)}")`,
              bank.branchId
            );
          }
        }
        for (const [label, lId] of [
          ['receivingLedger', rcp.receivingLedgerId],
          ['recoverableLedger', rcp.recoverableLedgerId],
        ] as const) {
          if (typeof lId === 'string') {
            const ledger = ledgerById.get(lId);
            if (ledger) {
              assertBranchMatchIfBothNonNull(
                `EmployeeRecoveryReceipt("${String(rcp.id)}")`,
                rcp.branchId,
                `${label} AccountLedger("${String(ledger.id)}")`,
                ledger.branchId
              );
            }
          }
        }
        for (const [label, jeId] of [
          ['journalEntry', rcp.journalEntryId],
          ['reversalJournalEntry', rcp.reversalJournalEntryId],
        ] as const) {
          if (typeof jeId === 'string') {
            const je = journalById.get(jeId);
            if (je) {
              assertBranchMatchIfBothNonNull(
                `EmployeeRecoveryReceipt("${String(rcp.id)}")`,
                rcp.branchId,
                `${label} JournalEntry("${String(je.id)}")`,
                je.branchId
              );
            }
          }
        }
      }
      for (const wo of hydratedRowsByModel.get('FinalSettlementWriteOff') ?? []) {
        const parentFs =
          typeof wo.finalSettlementId === 'string'
            ? finalSettlementByIdForBranch.get(wo.finalSettlementId)
            : undefined;
        if (!parentFs || parentFs.branchId === null || parentFs.branchId === undefined) continue;
        for (const [label, lId] of [
          ['expenseLedger', wo.expenseLedgerId],
          ['recoverableLedger', wo.recoverableLedgerId],
        ] as const) {
          if (typeof lId === 'string') {
            const ledger = ledgerById.get(lId);
            if (ledger) {
              assertBranchMatchIfBothNonNull(
                `FinalSettlementWriteOff("${String(wo.id)}") FinalSettlement("${String(parentFs.id)}")`,
                parentFs.branchId,
                `${label} AccountLedger("${String(ledger.id)}")`,
                ledger.branchId
              );
            }
          }
        }
        for (const [label, jeId] of [
          ['journalEntry', wo.journalEntryId],
          ['reversalJournalEntry', wo.reversalJournalEntryId],
        ] as const) {
          if (typeof jeId === 'string') {
            const je = journalById.get(jeId);
            if (je) {
              assertBranchMatchIfBothNonNull(
                `FinalSettlementWriteOff("${String(wo.id)}") FinalSettlement("${String(parentFs.id)}")`,
                parentFs.branchId,
                `${label} JournalEntry("${String(je.id)}")`,
                je.branchId
              );
            }
          }
        }
      }

      // 7. Validate all bundled receipt & branding files, paths, DB SHA-256 bindings & 1:1 completeness
      const filesByArchivePath = new Map<string, ValidatedRestoreFile>();
      const referencedArchivePaths = new Set<string>();

      const fileEntryPaths: string[] = [];
      for (const entryPath of entries.keys()) {
        if (entryPath.startsWith('files/')) {
          fileEntryPaths.push(entryPath);
        }
      }
      for (const entryPath of fileEntryPaths) {
        const entry = entries.get(entryPath);
        if (!entry) continue;
        const pathCheck = validateArchiveEntryPath(entryPath, companyId);
        if (!pathCheck.valid || pathCheck.kind !== 'file') {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `Disallowed or out-of-scope file entry "${entryPath}" in archive.`,
            400
          );
        }
        const segments = entryPath.split('/');
        // Expected: files/<receipts|branding>/<companyId>/<fileName>
        if (segments.length !== 4 || segments[2] !== companyId) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `Invalid file archive path structure "${entryPath}".`,
            400
          );
        }
        const sourceArea = segments[1] as 'receipts' | 'branding';
        const fileName = segments[3];
        const actualSha256 = crypto.createHash('sha256').update(entry.content).digest('hex');
        if (actualSha256 !== entry.sha256) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `SHA-256 verification failed for archive file "${entryPath}".`,
            400
          );
        }
        // Transfer buffer ownership directly without cloning to avoid doubling peak heap usage
        entries.delete(entryPath);
        const fileObj: ValidatedRestoreFile = {
          sourceArea,
          fileName,
          archivePath: entryPath,
          sha256: actualSha256,
          byteLength: entry.content.byteLength,
          content: entry.content,
        };
        transferredFiles.push(fileObj);
        filesByArchivePath.set(entryPath, fileObj);
      }

      // Verify every DB ExpenseClaimAttachment exists in archive with mandatory valid 64-hex SHA-256
      const attachmentRows = hydratedRowsByModel.get('ExpenseClaimAttachment') || [];
      for (const att of attachmentRows) {
        const storageKey = typeof att.storageKey === 'string' ? att.storageKey.trim() : '';
        const expectedPrefix = `${companyId}/`;
        if (
          !storageKey.startsWith(expectedPrefix) ||
          storageKey.includes('..') ||
          storageKey.includes('\\') ||
          storageKey.includes('\0')
        ) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `ExpenseClaimAttachment("${String(att.id)}") has invalid storageKey "${storageKey}".`
          );
        }
        const fileName = storageKey.slice(expectedPrefix.length);
        if (!fileName || fileName.includes('/')) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `ExpenseClaimAttachment("${String(att.id)}") has nested/invalid file segment in storageKey "${storageKey}".`
          );
        }
        const expectedArchivePath = `files/receipts/${companyId}/${fileName}`;
        const bundled = filesByArchivePath.get(expectedArchivePath);
        if (!bundled) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `Referenced receipt file "${expectedArchivePath}" for ExpenseClaimAttachment("${String(att.id)}") is missing from archive.`,
            422
          );
        }
        const dbSha = typeof att.sha256Hash === 'string' ? att.sha256Hash.trim().toLowerCase() : '';
        if (!SHA256_HEX_REGEX.test(dbSha)) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `ExpenseClaimAttachment("${String(att.id)}") is missing a valid 64-character hex sha256Hash.`,
            422
          );
        }
        if (bundled.sha256.toLowerCase() !== dbSha) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `Receipt file "${expectedArchivePath}" SHA-256 does not match ExpenseClaimAttachment("${String(att.id)}").sha256Hash.`,
            422
          );
        }
        referencedArchivePaths.add(expectedArchivePath);
      }

      // Helper to validate a branding asset's metadata, binary, SHA-256, company ownership, and optional fallback PNG.
      const validatedBrandingAssetIds = new Set<string>();
      const validateBrandingAssetBundle = (params: {
        assetId: string;
        sourceLabel: string;
        allowedMetaStatuses: readonly string[];
        requireStrictMetaFields: boolean;
        expectedCompanyId?: unknown;
        expectedMimeType?: unknown;
        expectedSha256?: unknown;
        expectedFileSizeBytes?: unknown;
      }): void => {
        const assetId = params.assetId.trim();
        if (!assetId || !SAFE_ASSET_ID_REGEX.test(assetId)) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} has missing or unsafe branding asset id.`,
            422
          );
        }

        if (params.expectedCompanyId !== undefined && params.expectedCompanyId !== companyId) {
          throw new RestoreValidationError(
            'COMPANY_ISOLATION_VIOLATION',
            `${params.sourceLabel} branding asset "${assetId}" belongs to company "${String(params.expectedCompanyId)}" instead of "${companyId}".`,
            403
          );
        }

        const metaPath = `files/branding/${companyId}/${assetId}.meta.json`;
        const metaFile = filesByArchivePath.get(metaPath);
        if (!metaFile) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" is missing from archive.`,
            422
          );
        }

        let parsedMeta: Record<string, unknown>;
        try {
          const rawMeta = JSON.parse(metaFile.content.toString('utf8'));
          if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
            throw new Error('not an object');
          }
          parsedMeta = rawMeta as Record<string, unknown>;
        } catch {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata file "${metaPath}" contains malformed JSON.`,
            422
          );
        }

        if (parsedMeta.id !== undefined && parsedMeta.id !== assetId) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" id mismatch ("${String(parsedMeta.id)}" != "${assetId}").`,
            422
          );
        }
        if (params.requireStrictMetaFields && parsedMeta.id !== assetId) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" is missing matching id.`,
            422
          );
        }

        if (parsedMeta.companyId !== undefined && parsedMeta.companyId !== companyId) {
          throw new RestoreValidationError(
            'COMPANY_ISOLATION_VIOLATION',
            `${params.sourceLabel} branding metadata "${metaPath}" belongs to company "${String(parsedMeta.companyId)}" instead of "${companyId}".`,
            403
          );
        }
        if (params.requireStrictMetaFields && parsedMeta.companyId !== companyId) {
          throw new RestoreValidationError(
            'COMPANY_ISOLATION_VIOLATION',
            `${params.sourceLabel} branding metadata "${metaPath}" is missing valid companyId ownership.`,
            403
          );
        }

        if (parsedMeta.status !== undefined) {
          if (
            typeof parsedMeta.status !== 'string' ||
            !params.allowedMetaStatuses.includes(parsedMeta.status)
          ) {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `${params.sourceLabel} branding metadata "${metaPath}" has unexpected status "${String(parsedMeta.status)}".`,
              422
            );
          }
        } else if (params.requireStrictMetaFields) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" is missing status.`,
            422
          );
        }

        const resolvedMimeType =
          params.expectedMimeType !== undefined ? params.expectedMimeType : parsedMeta.mimeType;
        const ext = resolveBrandingExtension(resolvedMimeType);
        if (!ext) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding asset "${assetId}" has unsupported or missing mimeType.`,
            422
          );
        }
        if (
          parsedMeta.mimeType !== undefined &&
          resolveBrandingExtension(parsedMeta.mimeType) !== ext
        ) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" mimeType does not match DB reference.`,
            422
          );
        }

        const expectedStorageKey = `${assetId}.${ext}`;
        if (parsedMeta.storageKey !== undefined && parsedMeta.storageKey !== expectedStorageKey) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" storageKey "${String(parsedMeta.storageKey)}" does not match "${expectedStorageKey}".`,
            422
          );
        }
        if (params.requireStrictMetaFields && parsedMeta.storageKey !== expectedStorageKey) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding metadata "${metaPath}" is missing valid storageKey.`,
            422
          );
        }

        const metaSha =
          typeof parsedMeta.sha256Hash === 'string'
            ? parsedMeta.sha256Hash.trim().toLowerCase()
            : '';
        const dbSha =
          typeof params.expectedSha256 === 'string'
            ? params.expectedSha256.trim().toLowerCase()
            : '';

        if (params.expectedSha256 !== undefined && !SHA256_HEX_REGEX.test(dbSha)) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding asset "${assetId}" metadata is missing a valid 64-character hex sha256Hash.`,
            422
          );
        }
        if (parsedMeta.sha256Hash !== undefined && !SHA256_HEX_REGEX.test(metaSha)) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding metadata "${metaPath}" contains an invalid sha256Hash.`,
            422
          );
        }
        if (dbSha && metaSha && dbSha !== metaSha) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding metadata "${metaPath}" sha256Hash disagrees with DB record.`,
            422
          );
        }
        const expectedSha = dbSha || metaSha;
        if (!SHA256_HEX_REGEX.test(expectedSha)) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding asset "${assetId}" is missing a valid 64-character hex sha256Hash.`,
            422
          );
        }

        const binPath = `files/branding/${companyId}/${assetId}.${ext}`;
        const binFile = filesByArchivePath.get(binPath);
        if (!binFile) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `${params.sourceLabel} branding binary "${binPath}" is missing from archive.`,
            422
          );
        }
        if (binFile.sha256.toLowerCase() !== expectedSha) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding binary "${binPath}" SHA-256 does not match metadata.`,
            422
          );
        }
        if (
          typeof parsedMeta.fileSizeBytes === 'number' &&
          parsedMeta.fileSizeBytes !== binFile.byteLength
        ) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding binary "${binPath}" size (${binFile.byteLength}) does not match metadata (${parsedMeta.fileSizeBytes}).`,
            422
          );
        }
        if (
          typeof params.expectedFileSizeBytes === 'number' &&
          params.expectedFileSizeBytes !== binFile.byteLength
        ) {
          throw new RestoreValidationError(
            'FILE_HASH_MISMATCH',
            `${params.sourceLabel} branding binary "${binPath}" size (${binFile.byteLength}) does not match DB reference (${params.expectedFileSizeBytes}).`,
            422
          );
        }

        referencedArchivePaths.add(binPath);
        referencedArchivePaths.add(metaPath);
        validatedBrandingAssetIds.add(assetId);

        // Optional rasterized fallback PNG referenced explicitly by meta.fallbackPngKey
        if (typeof parsedMeta.fallbackPngKey === 'string' && parsedMeta.fallbackPngKey.trim()) {
          const fallbackName = parsedMeta.fallbackPngKey.trim();
          if (fallbackName !== `${assetId}.fallback.png`) {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `${params.sourceLabel} branding metadata "${metaPath}" specifies unsafe fallbackPngKey "${fallbackName}".`,
              422
            );
          }
          const fallbackPath = `files/branding/${companyId}/${fallbackName}`;
          const fallbackFile = filesByArchivePath.get(fallbackPath);
          if (!fallbackFile) {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `${params.sourceLabel} branding fallback image "${fallbackPath}" is missing from archive.`,
              422
            );
          }
          if (
            fallbackFile.content.length < PNG_MAGIC_SIGNATURE.length ||
            !fallbackFile.content.subarray(0, PNG_MAGIC_SIGNATURE.length).equals(PNG_MAGIC_SIGNATURE)
          ) {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `${params.sourceLabel} branding fallback image "${fallbackPath}" is not a valid PNG binary.`,
              422
            );
          }
          referencedArchivePaths.add(fallbackPath);
        }
      };

      // 1. Verify every active BRANDING_ASSETS_V1 asset exists in archive with strict fail-closed checks
      const companySettings = hydratedRowsByModel.get('CompanySetting') || [];
      for (const setting of companySettings) {
        if (setting.key !== BRANDING_ASSETS_SETTING_KEY || typeof setting.value !== 'string') {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(setting.value);
        } catch {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `CompanySetting "${BRANDING_ASSETS_SETTING_KEY}" contains malformed JSON.`,
            422
          );
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `CompanySetting "${BRANDING_ASSETS_SETTING_KEY}" must be a JSON object.`,
            422
          );
        }
        const state = parsed as Record<string, unknown>;
        for (const slot of ['logo', 'seal', 'signature', 'paymentQr']) {
          const item = state[slot];
          if (item === null || item === undefined) continue;
          if (typeof item !== 'object' || Array.isArray(item)) {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `BRANDING_ASSETS_V1 slot "${slot}" is malformed.`,
              422
            );
          }
          const asset = item as Record<string, unknown>;
          if (asset.status !== 'ACTIVE') continue;
          validateBrandingAssetBundle({
            assetId: typeof asset.id === 'string' ? asset.id : '',
            sourceLabel: `Active branding ${slot}`,
            allowedMetaStatuses: ['ACTIVE'],
            requireStrictMetaFields: false,
            expectedCompanyId: asset.companyId,
            expectedMimeType: asset.mimeType,
            expectedSha256: asset.sha256Hash ?? '',
            expectedFileSizeBytes: asset.fileSizeBytes,
          });
        }
      }

      // 2. Verify archived/active branding assets referenced by immutable DOC_BRANDING_SNAPSHOT:* settings
      for (const setting of companySettings) {
        if (
          typeof setting.key !== 'string' ||
          !setting.key.startsWith(DOCUMENT_BRANDING_SNAPSHOT_PREFIX) ||
          typeof setting.value !== 'string' ||
          !setting.value.trim()
        ) {
          continue;
        }
        let parsedSnapshot: unknown;
        try {
          parsedSnapshot = JSON.parse(setting.value);
        } catch {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `CompanySetting "${setting.key}" contains malformed JSON.`,
            422
          );
        }
        if (!parsedSnapshot || typeof parsedSnapshot !== 'object' || Array.isArray(parsedSnapshot)) {
          continue;
        }
        const snap = parsedSnapshot as Record<string, unknown>;
        for (const idField of ['logoAssetId', 'sealAssetId', 'signatureAssetId', 'paymentQrAssetId'] as const) {
          const rawId = snap[idField];
          if (rawId === null || rawId === undefined || rawId === '') continue;
          if (typeof rawId !== 'string') {
            throw new RestoreValidationError(
              'INVALID_FILE_REFERENCE',
              `CompanySetting "${setting.key}" field "${idField}" must be a string.`,
              422
            );
          }
          const assetId = rawId.trim();
          if (validatedBrandingAssetIds.has(assetId)) {
            continue;
          }
          validateBrandingAssetBundle({
            assetId,
            sourceLabel: `Document branding snapshot ${setting.key} (${idField})`,
            allowedMetaStatuses: ['ARCHIVED', 'ACTIVE'],
            requireStrictMetaFields: true,
          });
        }
      }

      // 3. Verify PENDING_APPROVAL, REJECTED, and APPROVED/ARCHIVED branding assets referenced by CompanySettingsChangeRequest
      const settingsChangeRequests = hydratedRowsByModel.get('CompanySettingsChangeRequest') || [];
      for (const reqRow of settingsChangeRequests) {
        const rawPayload = reqRow.payload;
        if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
          continue;
        }
        const payload = rawPayload as Record<string, unknown>;
        if (payload.type !== 'COMPANY_BRANDING_ASSET' || payload.operation !== 'UPLOAD') {
          continue;
        }
        if (!payload.asset || typeof payload.asset !== 'object' || Array.isArray(payload.asset)) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `CompanySettingsChangeRequest "${String(reqRow.id)}" branding UPLOAD payload is missing asset metadata.`,
            422
          );
        }
        const asset = payload.asset as Record<string, unknown>;
        const assetId = typeof asset.id === 'string' ? asset.id.trim() : '';
        if (validatedBrandingAssetIds.has(assetId)) {
          continue;
        }
        const reqStatus = String(reqRow.status || '');
        const allowedMetaStatuses =
          reqStatus === 'PENDING'
            ? ['PENDING_APPROVAL']
            : reqStatus === 'REJECTED'
              ? ['REJECTED', 'ARCHIVED']
              : ['ACTIVE', 'ARCHIVED'];

        validateBrandingAssetBundle({
          assetId,
          sourceLabel: `CompanySettingsChangeRequest ${String(reqRow.id)} (${reqStatus})`,
          allowedMetaStatuses,
          requireStrictMetaFields: true,
          expectedCompanyId: asset.companyId,
          expectedMimeType: asset.mimeType,
          expectedSha256: asset.sha256Hash,
          expectedFileSizeBytes: asset.fileSizeBytes,
        });
      }

      // 4. Support archived branding assets replaced/removed by SUPER_ADMIN prior to any document issuance
      //    when explicitly anchored in company AuditLog (BRANDING_ASSET_UPLOADED) with valid ARCHIVED metadata.
      const auditLogs = hydratedRowsByModel.get('AuditLog') || [];
      for (const logRow of auditLogs) {
        if (logRow.action !== 'BRANDING_ASSET_UPLOADED' || typeof logRow.details !== 'string') {
          continue;
        }
        let parsedDetails: unknown;
        try {
          parsedDetails = JSON.parse(logRow.details);
        } catch {
          continue;
        }
        if (!parsedDetails || typeof parsedDetails !== 'object' || Array.isArray(parsedDetails)) {
          continue;
        }
        const rawAssetId = (parsedDetails as Record<string, unknown>).assetId;
        if (typeof rawAssetId !== 'string' || !rawAssetId.trim()) {
          continue;
        }
        const assetId = rawAssetId.trim();
        if (validatedBrandingAssetIds.has(assetId)) {
          continue;
        }
        const metaPath = `files/branding/${companyId}/${assetId}.meta.json`;
        if (!filesByArchivePath.has(metaPath)) {
          continue;
        }
        validateBrandingAssetBundle({
          assetId,
          sourceLabel: `Archived branding audit record ${String(logRow.id)}`,
          allowedMetaStatuses: ['ARCHIVED'],
          requireStrictMetaFields: true,
        });
      }

      // Reject ANY unreferenced file bundled under files/receipts/ or files/branding/
      for (const file of transferredFiles) {
        if (!referencedArchivePaths.has(file.archivePath)) {
          throw new RestoreValidationError(
            'INVALID_FILE_REFERENCE',
            `Unreferenced archive file "${file.archivePath}" is not linked to any ExpenseClaimAttachment or authorized company branding record.`,
            422
          );
        }
      }

      // Immediately clear decrypted bank secrets from in-memory payload & remaining raw archive entries
      for (const refKey of Object.keys(secretsPayload.secrets)) {
        delete secretsPayload.secrets[refKey];
      }
      disposeEntries();

      const totalRows = Object.values(validatedTableCounts).reduce((acc, n) => acc + n, 0);
      const totalFileBytes = transferredFiles.reduce((acc, f) => acc + f.byteLength, 0);

      const summary: RestoreValidationSummary = {
        valid: true,
        backupId: manifest.backupId,
        companyId,
        companyCode,
        companyName,
        createdAt: manifest.createdAt,
        archiveSha256,
        schemaVersion: manifest.schemaVersion,
        migrationCount: manifest.migrationCount,
        modelCount: BACKUP_COMPANY_MODELS.length,
        totalRows,
        tableCounts: validatedTableCounts,
        fileCount: transferredFiles.length,
        totalFileBytes,
        bankSecretCount: manifest.bankSecretCount,
        activeSuperAdminCount,
        strippedHostBackupHistoryRows,
        warnings,
      };

      return {
        header,
        manifest,
        archiveSha256,
        companyId,
        companyCode,
        companyName,
        hydratedRowsByModel,
        files: transferredFiles,
        summary,
        dispose: () => {
          disposeTransferredFiles();
          hydratedRowsByModel.clear();
        },
      };
    } catch (err) {
      disposeEntries();
      disposeTransferredFiles();
      throw err;
    }
  }
}

export type { DecryptedEntryRecord };
