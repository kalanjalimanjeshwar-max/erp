import { Prisma } from '@prisma/client';

/**
 * CoreERP Canonical Backup Schema Registry & Serializer (Phase 11B)
 *
 * Explicitly accounts for EVERY model in `prisma/schema.prisma` (55 total):
 * - 53 company-scoped models in strict topological foreign-key dependency order
 *   (forward = safe insert order; reverse = safe delete order).
 * - 1 platform-global model (`SystemSetting`) explicitly excluded from company backups.
 * - 1 environment-ephemeral company model (`PushSubscription`) explicitly excluded from
 *   company backups/restores and purged for the target company before restore deletion.
 *
 * Special scoping & ordering handled explicitly:
 * - `Company`: scoped by `id === companyId`.
 * - `QuotationLine`: no `companyId` column; scoped via `quotation: { companyId }` + parent ID verification.
 * - `InvoiceLine`: no `companyId` column; scoped via `invoice: { companyId }` + parent ID verification.
 * - `AccountGroup`: topologically ordered parent-before-child on `parentGroupId`.
 * - `JournalEntry`: topologically ordered original-before-reversal on `reversalOfId`.
 * - `Employee`: topologically ordered previous-before-rehired on `previousEmployeeId`.
 * - `EmployeeWorkPolicyRevision`: ordered by `(employeeId ASC, effectiveFrom ASC)` for trigger safety.
 *
 * Canonical Value Preservation:
 * - Prisma `Decimal` values are serialized as exact fixed-point decimal strings (never JS floats or scientific notation).
 * - `Date` values are serialized as UTC ISO-8601 strings.
 * - `Json` values are cloned and preserved verbatim.
 * - UUIDs and `DocumentNumberSequence` counters (`currentNumber`/`lastNumber`, `paddingZeros`) are preserved verbatim.
 */

export const CURRENT_BACKUP_SCHEMA_VERSION = '20261231020000_phase5e_c2c1_schema_registry_hardening';
export const CURRENT_BACKUP_MIGRATION_COUNT = 43;

export type BackupModelScopeKind = 'company_root' | 'direct_company_id' | 'parent_relation';

export interface BackupModelDescriptor {
  /** Exact Prisma model name from `prisma/schema.prisma` */
  modelName: string;
  /** PrismaClient delegate property name */
  delegateName: string;
  scope: BackupModelScopeKind;
  /** For `parent_relation` models without `companyId` */
  parentRelationName?: 'quotation' | 'invoice';
  parentForeignKeyField?: 'quotationId' | 'invoiceId';
  parentModelName?: 'Quotation' | 'Invoice';
  /** Deterministic primary sort key(s) */
  orderBy?: Record<string, 'asc' | 'desc'>[];
}

export interface ExcludedGlobalModelDescriptor {
  modelName: string;
  delegateName: string;
  reason: string;
}

export interface ExcludedEphemeralCompanyModelDescriptor {
  modelName: string;
  delegateName: string;
  reason: string;
}

/**
 * All 53 company-scoped Prisma models in exact topological FK dependency order.
 */
export const BACKUP_COMPANY_MODELS: readonly BackupModelDescriptor[] = [
  { modelName: 'Company', delegateName: 'company', scope: 'company_root' },
  { modelName: 'User', delegateName: 'user', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'RolePermission', delegateName: 'rolePermission', scope: 'direct_company_id', orderBy: [{ id: 'asc' }] },
  { modelName: 'CurrencyConfig', delegateName: 'currencyConfig', scope: 'direct_company_id', orderBy: [{ currencyCode: 'asc' }] },
  { modelName: 'FiscalPeriod', delegateName: 'fiscalPeriod', scope: 'direct_company_id', orderBy: [{ fiscalYear: 'asc' }, { periodNumber: 'asc' }] },
  { modelName: 'CompanySetting', delegateName: 'companySetting', scope: 'direct_company_id', orderBy: [{ key: 'asc' }] },
  { modelName: 'CompanySettingsChangeRequest', delegateName: 'companySettingsChangeRequest', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'Branch', delegateName: 'branch', scope: 'direct_company_id', orderBy: [{ code: 'asc' }] },
  { modelName: 'DocumentNumberSequence', delegateName: 'documentNumberSequence', scope: 'direct_company_id', orderBy: [{ documentType: 'asc' }, { fiscalYear: 'asc' }, { prefix: 'asc' }] },
  { modelName: 'AccountGroup', delegateName: 'accountGroup', scope: 'direct_company_id', orderBy: [{ code: 'asc' }, { id: 'asc' }] },
  { modelName: 'AccountLedger', delegateName: 'accountLedger', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'CompanyBankAccount', delegateName: 'companyBankAccount', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'JournalEntry', delegateName: 'journalEntry', scope: 'direct_company_id', orderBy: [{ entryDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'JournalLine', delegateName: 'journalLine', scope: 'direct_company_id', orderBy: [{ journalId: 'asc' }, { lineNumber: 'asc' }] },
  { modelName: 'Customer', delegateName: 'customer', scope: 'direct_company_id', orderBy: [{ code: 'asc' }, { id: 'asc' }] },
  { modelName: 'Quotation', delegateName: 'quotation', scope: 'direct_company_id', orderBy: [{ quotationDate: 'asc' }, { id: 'asc' }] },
  {
    modelName: 'QuotationLine',
    delegateName: 'quotationLine',
    scope: 'parent_relation',
    parentRelationName: 'quotation',
    parentForeignKeyField: 'quotationId',
    parentModelName: 'Quotation',
    orderBy: [{ quotationId: 'asc' }, { lineNumber: 'asc' }],
  },
  { modelName: 'Invoice', delegateName: 'invoice', scope: 'direct_company_id', orderBy: [{ invoiceDate: 'asc' }, { id: 'asc' }] },
  {
    modelName: 'InvoiceLine',
    delegateName: 'invoiceLine',
    scope: 'parent_relation',
    parentRelationName: 'invoice',
    parentForeignKeyField: 'invoiceId',
    parentModelName: 'Invoice',
    orderBy: [{ invoiceId: 'asc' }, { lineNumber: 'asc' }],
  },
  { modelName: 'CustomerReceipt', delegateName: 'customerReceipt', scope: 'direct_company_id', orderBy: [{ receiptDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'CustomerReceiptLine', delegateName: 'customerReceiptLine', scope: 'direct_company_id', orderBy: [{ receiptId: 'asc' }, { lineNumber: 'asc' }] },
  { modelName: 'ReceiptAllocation', delegateName: 'receiptAllocation', scope: 'direct_company_id', orderBy: [{ receiptId: 'asc' }, { invoiceId: 'asc' }] },
  { modelName: 'Department', delegateName: 'department', scope: 'direct_company_id', orderBy: [{ code: 'asc' }] },
  { modelName: 'Designation', delegateName: 'designation', scope: 'direct_company_id', orderBy: [{ code: 'asc' }] },
  { modelName: 'Shift', delegateName: 'shift', scope: 'direct_company_id', orderBy: [{ code: 'asc' }] },
  { modelName: 'UserBranchAccess', delegateName: 'userBranchAccess', scope: 'direct_company_id', orderBy: [{ userId: 'asc' }, { branchId: 'asc' }, { id: 'asc' }] },
  { modelName: 'Employee', delegateName: 'employee', scope: 'direct_company_id', orderBy: [{ employeeCode: 'asc' }, { id: 'asc' }] },
  { modelName: 'EmployeeWorkPolicyRevision', delegateName: 'employeeWorkPolicyRevision', scope: 'direct_company_id', orderBy: [{ employeeId: 'asc' }, { effectiveFrom: 'asc' }] },
  { modelName: 'SalaryRevision', delegateName: 'salaryRevision', scope: 'direct_company_id', orderBy: [{ employeeId: 'asc' }, { effectiveFrom: 'asc' }] },
  { modelName: 'LeaveType', delegateName: 'leaveType', scope: 'direct_company_id', orderBy: [{ code: 'asc' }] },
  { modelName: 'LeaveRequest', delegateName: 'leaveRequest', scope: 'direct_company_id', orderBy: [{ startDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'BiometricTerminal', delegateName: 'biometricTerminal', scope: 'direct_company_id', orderBy: [{ deviceSerialNumber: 'asc' }] },
  { modelName: 'RawPunchLog', delegateName: 'rawPunchLog', scope: 'direct_company_id', orderBy: [{ punchTime: 'asc' }, { id: 'asc' }] },
  { modelName: 'Attendance', delegateName: 'attendance', scope: 'direct_company_id', orderBy: [{ workDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'AttendancePunchEvent', delegateName: 'attendancePunchEvent', scope: 'direct_company_id', orderBy: [{ punchTime: 'asc' }, { id: 'asc' }] },
  { modelName: 'AttendanceInterval', delegateName: 'attendanceInterval', scope: 'direct_company_id', orderBy: [{ attendanceId: 'asc' }, { sequence: 'asc' }] },
  { modelName: 'PayrollPeriod', delegateName: 'payrollPeriod', scope: 'direct_company_id', orderBy: [{ year: 'asc' }, { month: 'asc' }] },
  { modelName: 'Payslip', delegateName: 'payslip', scope: 'direct_company_id', orderBy: [{ payrollPeriodId: 'asc' }, { employeeId: 'asc' }] },
  { modelName: 'ExpenseClaim', delegateName: 'expenseClaim', scope: 'direct_company_id', orderBy: [{ originalExpenseDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'ExpenseClaimAttachment', delegateName: 'expenseClaimAttachment', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'ExpenseClaimLine', delegateName: 'expenseClaimLine', scope: 'direct_company_id', orderBy: [{ claimId: 'asc' }, { id: 'asc' }] },
  { modelName: 'ExpenseClaimEvent', delegateName: 'expenseClaimEvent', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'FinalSettlement', delegateName: 'finalSettlement', scope: 'direct_company_id', orderBy: [{ settlementDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'FinalSettlementLine', delegateName: 'finalSettlementLine', scope: 'direct_company_id', orderBy: [{ finalSettlementId: 'asc' }, { lineNumber: 'asc' }] },
  { modelName: 'PaymentVoucher', delegateName: 'paymentVoucher', scope: 'direct_company_id', orderBy: [{ voucherDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'PaymentVoucherLine', delegateName: 'paymentVoucherLine', scope: 'direct_company_id', orderBy: [{ paymentVoucherId: 'asc' }, { lineNumber: 'asc' }] },
  { modelName: 'EmployeeAdvanceAllocation', delegateName: 'employeeAdvanceAllocation', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'FinalSettlementAdvanceRecovery', delegateName: 'finalSettlementAdvanceRecovery', scope: 'direct_company_id', orderBy: [{ finalSettlementId: 'asc' }, { paymentVoucherId: 'asc' }, { id: 'asc' }] },
  { modelName: 'FinalSettlementWriteOff', delegateName: 'finalSettlementWriteOff', scope: 'direct_company_id', orderBy: [{ writeOffDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'EmployeeRecoveryReceipt', delegateName: 'employeeRecoveryReceipt', scope: 'direct_company_id', orderBy: [{ receiptDate: 'asc' }, { id: 'asc' }] },
  { modelName: 'Notification', delegateName: 'notification', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'NotificationUserState', delegateName: 'notificationUserState', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  { modelName: 'AuditLog', delegateName: 'auditLog', scope: 'direct_company_id', orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
] as const;

/**
 * Platform-global models explicitly excluded from company-scoped backups.
 */
export const EXCLUDED_GLOBAL_MODELS: readonly ExcludedGlobalModelDescriptor[] = [
  {
    modelName: 'SystemSetting',
    delegateName: 'systemSetting',
    reason: 'Platform-wide global configuration without companyId; excluded to preserve strict company isolation.',
  },
] as const;

/**
 * Company-scoped, environment-ephemeral models intentionally excluded from company
 * backup exports and restores (e.g. device push endpoints bound to a specific
 * deployment's VAPID keys and browser origin). Target-company rows are explicitly
 * purged during restore before User/Company deletion.
 */
export const EXCLUDED_EPHEMERAL_COMPANY_MODELS: readonly ExcludedEphemeralCompanyModelDescriptor[] = [
  {
    modelName: 'PushSubscription',
    delegateName: 'pushSubscription',
    reason:
      'Environment-specific Web Push device registration bound to deployment VAPID keys and browser origin; must never be exported or restored across environments.',
  },
] as const;

export const ALL_ACCOUNTED_PRISMA_MODELS: readonly string[] = [
  ...BACKUP_COMPANY_MODELS.map((m) => m.modelName),
  ...EXCLUDED_GLOBAL_MODELS.map((m) => m.modelName),
  ...EXCLUDED_EPHEMERAL_COMPANY_MODELS.map((m) => m.modelName),
];

export class BackupSchemaIsolationError extends Error {
  public readonly code = 'CROSS_COMPANY_DATA_VIOLATION';
  public readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = 'BackupSchemaIsolationError';
  }
}

/**
 * Detects Prisma Decimal / decimal.js instances without relying on `instanceof` across realms.
 */
function isDecimalLike(value: unknown): value is Prisma.Decimal {
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (value instanceof Prisma.Decimal) {
    return true;
  }
  const obj = value as Record<string, unknown>;
  return (
    Array.isArray(obj.d) &&
    typeof obj.e === 'number' &&
    typeof obj.s === 'number' &&
    typeof obj.toFixed === 'function'
  );
}

/**
 * Converts a Decimal.js / Prisma.Decimal instance to an exact canonical non-scientific string
 * (e.g., "0", "1234.56", "0.000001", "-99999999999999.9999").
 */
export function serializeDecimalCanonical(value: Prisma.Decimal): string {
  // `toFixed()` with no arguments in decimal.js outputs exact full precision
  // without scientific notation (unlike `toString()` which switches to `1e-7` / `1e+21`).
  const raw = value.toFixed();
  if (raw === '-0') {
    return '0';
  }
  return raw;
}

/**
 * Recursively converts a database row into deterministic JSON-safe canonical form:
 * - Prisma.Decimal -> exact fixed-point string (never JS float)
 * - Date -> UTC ISO-8601 string
 * - BigInt -> base-10 string
 * - Uint8Array / Buffer -> base64 string
 * - Plain objects / arrays -> recursively serialized (preserves JSON columns verbatim)
 */
export function serializeBackupValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value === undefined ? null : null;
  }
  if (isDecimalLike(value)) {
    return serializeDecimalCanonical(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'bigint') {
    return value.toString(10);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString('base64');
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeBackupValue(item));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = serializeBackupValue(v);
      }
    }
    return out;
  }
  return value;
}

export function serializeBackupRow(row: Record<string, unknown>): Record<string, unknown> {
  return serializeBackupValue(row) as Record<string, unknown>;
}

/**
 * Topologically sorts self-referencing records (`AccountGroup.parentGroupId`, `JournalEntry.reversalOfId`, `Employee.previousEmployeeId`)
 * so parents/originals/previous employments always precede children/reversals/rehires in the exported NDJSON stream.
 */
export function sortSelfReferencingRows<T extends Record<string, unknown>>(
  rows: T[],
  idField: string,
  parentField: string
): T[] {
  if (rows.length <= 1) return rows;

  const byId = new Map<string, T>();
  for (const row of rows) {
    const id = row[idField];
    if (typeof id === 'string') {
      byId.set(id, row);
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const result: T[] = [];

  const visit = (row: T) => {
    const id = typeof row[idField] === 'string' ? (row[idField] as string) : '';
    if (!id) {
      result.push(row);
      return;
    }
    if (visited.has(id) || visiting.has(id)) {
      // Already emitted or active ancestor in a cycle; outermost call will emit `id` exactly once.
      return;
    }
    visiting.add(id);
    const parentId = row[parentField];
    if (typeof parentId === 'string' && parentId !== id) {
      const parent = byId.get(parentId);
      if (parent) {
        visit(parent);
      }
    }
    visiting.delete(id);
    if (!visited.has(id)) {
      visited.add(id);
      result.push(row);
    }
  };

  for (const row of rows) {
    visit(row);
  }

  return result;
}

/**
 * Verifies every exported row belongs exclusively to `companyId`.
 * For parent-scoped models (`QuotationLine`, `InvoiceLine`), verifies the parent FK
 * exists in the company's already-exported parent ID set.
 */
export function assertRowsBelongToCompany(params: {
  descriptor: BackupModelDescriptor;
  rows: Record<string, unknown>[];
  companyId: string;
  exportedParentIds: Map<string, Set<string>>;
}): void {
  const { descriptor, rows, companyId, exportedParentIds } = params;

  for (const row of rows) {
    if (descriptor.scope === 'company_root') {
      if (row.id !== companyId) {
        throw new BackupSchemaIsolationError(
          `Company isolation violation in ${descriptor.modelName}: encountered company id "${String(row.id)}" outside target company "${companyId}".`
        );
      }
    } else if (descriptor.scope === 'direct_company_id') {
      if (row.companyId !== companyId) {
        throw new BackupSchemaIsolationError(
          `Company isolation violation in ${descriptor.modelName}: row "${String(row.id)}" has companyId "${String(row.companyId)}" instead of "${companyId}".`
        );
      }
    } else if (descriptor.scope === 'parent_relation') {
      const parentModel = descriptor.parentModelName!;
      const fkField = descriptor.parentForeignKeyField!;
      const allowedParents = exportedParentIds.get(parentModel);
      const fkVal = row[fkField];
      if (typeof fkVal !== 'string' || !allowedParents || !allowedParents.has(fkVal)) {
        throw new BackupSchemaIsolationError(
          `Company isolation violation in ${descriptor.modelName}: row "${String(row.id)}" references parent ${parentModel} "${String(fkVal)}" not belonging to company "${companyId}".`
        );
      }
    }
  }
}

/**
 * Queries a single model inside an active `REPEATABLE READ READ ONLY` transaction client,
 * strictly scoped to `companyId`, and returns canonically serialized, topologically ordered rows.
 */
export async function fetchScopedModelRows(params: {
  tx: Record<string, unknown>;
  descriptor: BackupModelDescriptor;
  companyId: string;
  exportedParentIds: Map<string, Set<string>>;
}): Promise<Record<string, unknown>[]> {
  const { tx, descriptor, companyId, exportedParentIds } = params;
  const delegate = tx[descriptor.delegateName] as
    | { findMany: (args: Record<string, unknown>) => Promise<Record<string, unknown>[]> }
    | undefined;

  if (!delegate || typeof delegate.findMany !== 'function') {
    throw new Error(
      `Prisma transaction client is missing expected model delegate "${descriptor.delegateName}" for model "${descriptor.modelName}".`
    );
  }

  let where: Record<string, unknown>;
  if (descriptor.scope === 'company_root') {
    where = { id: companyId };
  } else if (descriptor.scope === 'direct_company_id') {
    where = { companyId };
  } else {
    // QuotationLine -> { quotation: { companyId } }, InvoiceLine -> { invoice: { companyId } }
    where = { [descriptor.parentRelationName!]: { companyId } };
  }

  const rawRows = await delegate.findMany({
    where,
    ...(descriptor.orderBy ? { orderBy: descriptor.orderBy } : {}),
  });

  // Strict post-fetch tenant isolation verification before serialization
  assertRowsBelongToCompany({
    descriptor,
    rows: rawRows,
    companyId,
    exportedParentIds,
  });

  // Track parent IDs for QuotationLine / InvoiceLine ownership verification
  if (descriptor.modelName === 'Quotation' || descriptor.modelName === 'Invoice') {
    const ids = new Set<string>();
    for (const row of rawRows) {
      if (typeof row.id === 'string') {
        ids.add(row.id);
      }
    }
    exportedParentIds.set(descriptor.modelName, ids);
  }

  let orderedRows = rawRows;
  if (descriptor.modelName === 'AccountGroup') {
    orderedRows = sortSelfReferencingRows(rawRows, 'id', 'parentGroupId');
  } else if (descriptor.modelName === 'JournalEntry') {
    orderedRows = sortSelfReferencingRows(rawRows, 'id', 'reversalOfId');
  } else if (descriptor.modelName === 'Employee') {
    orderedRows = sortSelfReferencingRows(rawRows, 'id', 'previousEmployeeId');
  }

  return orderedRows.map((row) => serializeBackupRow(row));
}

/**
 * Formats serialized rows into canonical NDJSON (one JSON object per line, trailing `\n` if non-empty).
 */
export function rowsToNdjsonBuffer(rows: Record<string, unknown>[]): Buffer {
  if (rows.length === 0) {
    return Buffer.alloc(0);
  }
  const lines = rows.map((row) => JSON.stringify(row));
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}
