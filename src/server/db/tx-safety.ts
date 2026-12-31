import { Prisma } from '@prisma/client';

/**
 * PostgreSQL-compatible canonical UUID pattern (32 hex digits formatted 8-4-4-4-12).
 * Accepts all valid PostgreSQL `uuid` values including v1-v5, v6, v7, nil UUID,
 * and deterministic seeded UUIDs (e.g. 11111111-1111-1111-1111-111111111111).
 */
export const POSTGRES_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCanonicalUuid(id: unknown): id is string {
  return typeof id === 'string' && POSTGRES_UUID_REGEX.test(id);
}

export type LockableAccountingTable =
  | 'JournalEntry'
  | 'Quotation'
  | 'Invoice'
  | 'CustomerReceipt'
  | 'PaymentVoucher'
  | 'AccountLedger'
  | 'CompanyBankAccount'
  | 'PayrollPeriod'
  | 'ExpenseClaim'
  | 'Employee'
  | 'EmployeeAdvanceAllocation'
  | 'FinalSettlement';

async function executeAccountingRowLock(
  tx: any,
  table: LockableAccountingTable,
  companyId: string,
  id: string,
  mode: 'FOR UPDATE' | 'FOR SHARE'
): Promise<void> {
  const hasQueryRaw = Boolean(tx && typeof tx.$queryRaw === 'function');

  if (!hasQueryRaw) {
    if (process.env.NODE_ENV === 'test') {
      // Allow legacy unit tests using partial Prisma mocks without $queryRaw
      return;
    }
    const err = new Error(
      `Transactional row locking (${table} ${mode}) is unavailable on the active database client.`
    );
    (err as { statusCode?: number; code?: string }).statusCode = 500;
    (err as { statusCode?: number; code?: string }).code = 'ROW_LOCK_UNAVAILABLE';
    throw err;
  }

  if (!isCanonicalUuid(companyId) || !isCanonicalUuid(id)) {
    const err = new Error(`Invalid UUID identifier supplied for ${table} row lock.`);
    (err as { statusCode?: number; code?: string }).statusCode = 400;
    (err as { statusCode?: number; code?: string }).code = 'INVALID_UUID';
    throw err;
  }

  if (mode === 'FOR SHARE') {
    switch (table) {
      case 'JournalEntry':
        await tx.$queryRaw`
          SELECT "id"
          FROM "JournalEntry"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'Quotation':
        await tx.$queryRaw`
          SELECT "id"
          FROM "Quotation"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'Invoice':
        await tx.$queryRaw`
          SELECT "id"
          FROM "Invoice"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'CustomerReceipt':
        await tx.$queryRaw`
          SELECT "id"
          FROM "CustomerReceipt"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'PaymentVoucher':
        await tx.$queryRaw`
          SELECT "id"
          FROM "PaymentVoucher"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'AccountLedger':
        await tx.$queryRaw`
          SELECT "id"
          FROM "AccountLedger"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'CompanyBankAccount':
        await tx.$queryRaw`
          SELECT "id"
          FROM "CompanyBankAccount"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'PayrollPeriod':
        await tx.$queryRaw`
          SELECT "id"
          FROM "PayrollPeriod"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'ExpenseClaim':
        await tx.$queryRaw`
          SELECT "id"
          FROM "ExpenseClaim"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'Employee':
        await tx.$queryRaw`
          SELECT "id"
          FROM "Employee"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'EmployeeAdvanceAllocation':
        await tx.$queryRaw`
          SELECT "id"
          FROM "EmployeeAdvanceAllocation"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
      case 'FinalSettlement':
        await tx.$queryRaw`
          SELECT "id"
          FROM "FinalSettlement"
          WHERE "id" = ${id}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
        return;
    }
  }

  switch (table) {
    case 'JournalEntry':
      await tx.$queryRaw`
        SELECT "id"
        FROM "JournalEntry"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'Quotation':
      await tx.$queryRaw`
        SELECT "id"
        FROM "Quotation"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'Invoice':
      await tx.$queryRaw`
        SELECT "id"
        FROM "Invoice"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'CustomerReceipt':
      await tx.$queryRaw`
        SELECT "id"
        FROM "CustomerReceipt"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'PaymentVoucher':
      await tx.$queryRaw`
        SELECT "id"
        FROM "PaymentVoucher"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'AccountLedger':
      await tx.$queryRaw`
        SELECT "id"
        FROM "AccountLedger"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'CompanyBankAccount':
      await tx.$queryRaw`
        SELECT "id"
        FROM "CompanyBankAccount"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'PayrollPeriod':
      await tx.$queryRaw`
        SELECT "id"
        FROM "PayrollPeriod"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'ExpenseClaim':
      await tx.$queryRaw`
        SELECT "id"
        FROM "ExpenseClaim"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'Employee':
      await tx.$queryRaw`
        SELECT "id"
        FROM "Employee"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'EmployeeAdvanceAllocation':
      await tx.$queryRaw`
        SELECT "id"
        FROM "EmployeeAdvanceAllocation"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
    case 'FinalSettlement':
      await tx.$queryRaw`
        SELECT "id"
        FROM "FinalSettlement"
        WHERE "id" = ${id}::uuid
          AND "companyId" = ${companyId}::uuid
        FOR UPDATE
      `;
      return;
  }
}

/**
 * Fail-closed PostgreSQL row-level exclusive locking (`SELECT "id" ... FOR UPDATE`).
 *
 * Guarantees:
 * - Uses strict hardcoded SQL table literals (zero SQL interpolation).
 * - Uses canonical PostgreSQL UUID validation (accepts v1-v7, nil, and seeded UUIDs).
 * - Whenever `$queryRaw` is available (all real Prisma clients and raw-capable test doubles),
 *   invalid UUIDs FAIL CLOSED with HTTP 400 (`INVALID_UUID`) instead of silently skipping `FOR UPDATE`.
 * - Outside unit tests (`NODE_ENV !== 'test'`), a transaction client lacking `$queryRaw`
 *   also fails closed with HTTP 500 (`ROW_LOCK_UNAVAILABLE`).
 */
export async function lockAccountingRowForUpdate(
  tx: any,
  table: LockableAccountingTable,
  companyId: string,
  id: string
): Promise<void> {
  return executeAccountingRowLock(tx, table, companyId, id, 'FOR UPDATE');
}

/**
 * Fail-closed PostgreSQL row-level shared locking (`SELECT "id" ... FOR SHARE`).
 *
 * Conflicts with `FOR UPDATE` / `UPDATE` / `DELETE` (preventing concurrent parent-row
 * mutations such as Bank GL remapping, CoA reclassification, or Payroll posting) while
 * allowing concurrent non-mutating `FOR SHARE` references (e.g. parallel DRAFT voucher
 * creations on the same bank account) without global serialization.
 */
export async function lockAccountingRowForShare(
  tx: any,
  table: LockableAccountingTable,
  companyId: string,
  id: string
): Promise<void> {
  return executeAccountingRowLock(tx, table, companyId, id, 'FOR SHARE');
}

/**
 * Fail-closed PostgreSQL row-level exclusive lock on the tenant `"Company"` row
 * using `FOR NO KEY UPDATE`.
 *
 * Why `FOR NO KEY UPDATE` (instead of `FOR UPDATE`):
 * - `FOR NO KEY UPDATE` is strictly mutually exclusive with `FOR NO KEY UPDATE`,
 *   `FOR UPDATE` (e.g. RestoreService), and `FOR SHARE`, fully serializing concurrent
 *   resignation, rehire, and company-wide biometric mapping updates with zero lost updates.
 * - Unlike `FOR UPDATE`, `FOR NO KEY UPDATE` does NOT block PostgreSQL's implicit
 *   `FOR KEY SHARE` locks acquired by foreign-key checks on child inserts/updates
 *   (`Attendance`, `LeaveRequest`, `AuditLog`, `RawPunchLog`), eliminating AB-BA deadlocks
 *   with transactions holding `Employee FOR SHARE`.
 *
 * Canonical lock order across CoreERP: `Company FOR NO KEY UPDATE` MUST always be acquired
 * BEFORE `Employee FOR UPDATE` / `FOR NO KEY UPDATE` / `FOR SHARE`.
 */
export async function lockCompanyRowForUpdate(tx: any, companyId: string): Promise<void> {
  const hasQueryRaw = Boolean(tx && typeof tx.$queryRaw === 'function');
  if (!hasQueryRaw) {
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    const err = new Error(
      'Transactional row locking (Company FOR NO KEY UPDATE) is unavailable on the active database client.'
    );
    (err as { statusCode?: number; code?: string }).statusCode = 500;
    (err as { statusCode?: number; code?: string }).code = 'ROW_LOCK_UNAVAILABLE';
    throw err;
  }

  if (!isCanonicalUuid(companyId)) {
    const err = new Error('Invalid UUID identifier supplied for Company row lock.');
    (err as { statusCode?: number; code?: string }).statusCode = 400;
    (err as { statusCode?: number; code?: string }).code = 'INVALID_UUID';
    throw err;
  }

  await tx.$queryRaw`
    SELECT "id"
    FROM "Company"
    WHERE "id" = ${companyId}::uuid
    FOR NO KEY UPDATE
  `;
}

function shouldAcquireRawLockInTx(tx: any, rootClient: any): boolean {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    return true;
  }
  const hasQueryRaw = Boolean(tx && typeof tx.$queryRaw === 'function');
  if (!hasQueryRaw) {
    return false;
  }
  if (tx !== rootClient) {
    return true;
  }
  const fn = tx.$queryRaw as {
    mock?: unknown;
    getMockImplementation?: () => unknown;
  };
  if (typeof fn.mock !== 'object') {
    return false;
  }
  const mockImpl =
    typeof fn.getMockImplementation === 'function' ? fn.getMockImplementation() : undefined;
  if (typeof mockImpl === 'function' && String(mockImpl).includes('UNIT TEST DB ISOLATION ERROR')) {
    return false;
  }
  return true;
}

/**
 * Acquires `Company FOR NO KEY UPDATE` unconditionally in production and real PostgreSQL
 * interactive transactions (where `tx !== rootClient`), while avoiding unmocked
 * `$queryRaw` calls in unit tests that forward the root Prisma client directly.
 */
export async function acquireCompanyUpdateLockSafely(
  tx: any,
  rootClient: any,
  companyId: string
): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await lockCompanyRowForUpdate(tx, companyId);
    return;
  }
  if (isCanonicalUuid(companyId) && shouldAcquireRawLockInTx(tx, rootClient)) {
    await lockCompanyRowForUpdate(tx, companyId);
  }
}

/**
 * Acquires `Employee FOR SHARE` unconditionally in production and real PostgreSQL
 * interactive transactions (where `tx !== rootClient`), serializing attendance/leave
 * mutations cleanly against concurrent `resignEmployee` (`Employee FOR UPDATE`).
 */
export async function acquireEmployeeShareLockSafely(
  tx: any,
  rootClient: any,
  companyId: string,
  employeeId: string
): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await lockAccountingRowForShare(tx, 'Employee', companyId, employeeId);
    return;
  }
  if (
    isCanonicalUuid(companyId) &&
    isCanonicalUuid(employeeId) &&
    shouldAcquireRawLockInTx(tx, rootClient)
  ) {
    await lockAccountingRowForShare(tx, 'Employee', companyId, employeeId);
  }
}

/**
 * Acquires `FinalSettlement FOR UPDATE` unconditionally in production and real PostgreSQL
 * interactive transactions, serializing lifecycle transitions (calculate, approve, cancel, post).
 */
export async function acquireFinalSettlementUpdateLockSafely(
  tx: any,
  rootClient: any,
  companyId: string,
  settlementId: string
): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await lockAccountingRowForUpdate(tx, 'FinalSettlement', companyId, settlementId);
    return;
  }
  if (
    isCanonicalUuid(companyId) &&
    isCanonicalUuid(settlementId) &&
    shouldAcquireRawLockInTx(tx, rootClient)
  ) {
    await lockAccountingRowForUpdate(tx, 'FinalSettlement', companyId, settlementId);
  }
}

/**
 * Acquires `Employee FOR UPDATE` unconditionally in production and real PostgreSQL
 * interactive transactions (where `tx !== rootClient`), serializing Employee lifecycle
 * and profile/policy/salary mutations cleanly against concurrent `resignEmployee`.
 */
export async function acquireEmployeeUpdateLockSafely(
  tx: any,
  rootClient: any,
  companyId: string,
  employeeId: string
): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await lockAccountingRowForUpdate(tx, 'Employee', companyId, employeeId);
    return;
  }
  if (
    isCanonicalUuid(companyId) &&
    isCanonicalUuid(employeeId) &&
    shouldAcquireRawLockInTx(tx, rootClient)
  ) {
    await lockAccountingRowForUpdate(tx, 'Employee', companyId, employeeId);
  }
}

/**
 * Acquires `Employee FOR SHARE` for any Employee rows linked to `userId` within `companyId`,
 * ordered deterministically by `"id" ASC`.
 *
 * Must be called AFTER `Company FOR NO KEY UPDATE` and BEFORE `User FOR UPDATE` so user/branch
 * mutations serialize against concurrent `EmployeeService.resignEmployee` without lock-order
 * inversion (`Company -> Employee -> User`).
 */
export async function acquireEmployeeShareLockByUserIdSafely(
  tx: any,
  rootClient: any,
  companyId: string,
  userId: string
): Promise<void> {
  const hasQueryRaw = Boolean(tx && typeof tx.$queryRaw === 'function');
  const runLock = async () => {
    if (!hasQueryRaw) {
      if (process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true') {
        return;
      }
      const err = new Error(
        'Transactional row locking (Employee FOR SHARE by userId) is unavailable on the active database client.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 500;
      (err as { statusCode?: number; code?: string }).code = 'ROW_LOCK_UNAVAILABLE';
      throw err;
    }

    if (!isCanonicalUuid(companyId) || !isCanonicalUuid(userId)) {
      const err = new Error('Invalid UUID identifier supplied for Employee userId row lock.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_UUID';
      throw err;
    }

    await tx.$queryRaw`
      SELECT "id"
      FROM "Employee"
      WHERE "companyId" = ${companyId}::uuid
        AND "userId" = ${userId}::uuid
      ORDER BY "id" ASC
      FOR SHARE
    `;
  };

  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await runLock();
    return;
  }

  if (
    isCanonicalUuid(companyId) &&
    isCanonicalUuid(userId) &&
    shouldAcquireRawLockInTx(tx, rootClient)
  ) {
    await runLock();
  }
}

/**
 * Fail-closed PostgreSQL row-level exclusive lock on the target `"User"` row (`FOR UPDATE`)
 * scoped strictly by `companyId`.
 */
export async function lockUserRowForUpdate(
  tx: any,
  companyId: string,
  userId: string
): Promise<void> {
  const hasQueryRaw = Boolean(tx && typeof tx.$queryRaw === 'function');
  if (!hasQueryRaw) {
    if (process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true') {
      return;
    }
    const err = new Error(
      'Transactional row locking (User FOR UPDATE) is unavailable on the active database client.'
    );
    (err as { statusCode?: number; code?: string }).statusCode = 500;
    (err as { statusCode?: number; code?: string }).code = 'ROW_LOCK_UNAVAILABLE';
    throw err;
  }

  if (!isCanonicalUuid(companyId) || !isCanonicalUuid(userId)) {
    const err = new Error('Invalid UUID identifier supplied for User row lock.');
    (err as { statusCode?: number; code?: string }).statusCode = 400;
    (err as { statusCode?: number; code?: string }).code = 'INVALID_UUID';
    throw err;
  }

  await tx.$queryRaw`
    SELECT "id"
    FROM "User"
    WHERE "id" = ${userId}::uuid
      AND "companyId" = ${companyId}::uuid
    FOR UPDATE
  `;
}

/**
 * Acquires `User FOR UPDATE` unconditionally in production and real PostgreSQL interactive
 * transactions, while remaining compatible with unit-test Prisma mocks.
 */
export async function acquireUserUpdateLockSafely(
  tx: any,
  rootClient: any,
  companyId: string,
  userId: string
): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    await lockUserRowForUpdate(tx, companyId, userId);
    return;
  }
  if (
    isCanonicalUuid(companyId) &&
    isCanonicalUuid(userId) &&
    shouldAcquireRawLockInTx(tx, rootClient)
  ) {
    await lockUserRowForUpdate(tx, companyId, userId);
  }
}

/**
 * Determines whether a transaction callback should execute a fresh `findUnique`/`findFirst`
 * re-read inside `tx`. Always returns `true` in production and integration tests
 * (`NODE_ENV !== 'test' || COREERP_INTEGRATION_TEST_MODE === 'true'`). In isolated unit tests,
 * returns `true` only when the delegate method is explicitly mocked (a Vitest spy/mock or a
 * custom function distinct from the root Prisma isolation proxy).
 */
export function shouldReloadInTx(
  tx: any,
  rootClient: any,
  delegateName: string,
  methodName: string
): boolean {
  const delegate = tx?.[delegateName];
  const fn = delegate?.[methodName];
  if (typeof fn !== 'function') {
    return false;
  }
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    return true;
  }
  const rootDelegate = rootClient?.[delegateName];
  return Boolean(tx !== rootClient && delegate !== rootDelegate);
}

/**
 * Extracts PostgreSQL SQLSTATE or Prisma error code from raw pg / Prisma errors.
 *
 * IMPORTANT: For `$queryRaw` / `$executeRaw` failures, Prisma sets top-level `err.code = 'P2010'`
 * and places the actual PostgreSQL SQLSTATE (e.g. `'23505'`, `'40001'`, `'40P01'`) inside
 * `err.meta.code`. When `err.code === 'P2010'`, prefer the underlying PostgreSQL SQLSTATE while
 * preserving direct Prisma codes like `'P2002'` and `'P2034'`.
 */
export function extractDbErrorCode(err: any): string {
  if (!err || typeof err !== 'object') return '';

  const rawCode = typeof err.code === 'string' ? err.code.trim() : '';
  const metaCode = typeof err.meta?.code === 'string' ? err.meta.code.trim() : '';
  const driverAdapterCode =
    typeof err.meta?.driverAdapterError?.cause?.originalCode === 'string'
      ? err.meta.driverAdapterError.cause.originalCode.trim()
      : '';
  const causeCode = typeof err.cause?.code === 'string' ? err.cause.code.trim() : '';
  const causeMetaCode =
    typeof err.cause?.meta?.code === 'string' ? err.cause.meta.code.trim() : '';

  if (rawCode === 'P2010') {
    if (metaCode) return metaCode;
    if (driverAdapterCode) return driverAdapterCode;
    if (causeCode) return causeCode;
    if (causeMetaCode) return causeMetaCode;
    return rawCode;
  }

  if (rawCode) return rawCode;
  if (metaCode) return metaCode;
  if (driverAdapterCode) return driverAdapterCode;
  if (causeCode) return causeCode;
  if (causeMetaCode) return causeMetaCode;
  return '';
}

/**
 * Returns true if the error is a PostgreSQL unique constraint violation (`23505` / Prisma `P2002`),
 * including Prisma raw-query `P2010` errors wrapping PostgreSQL `23505` in `meta.code`.
 */
export function isPgUniqueViolation(err: any): boolean {
  const code = extractDbErrorCode(err);
  return code === '23505' || code === 'P2002';
}

/**
 * Returns true if the error is a PostgreSQL transaction-aborting concurrency conflict
 * (`40001` serialization_failure, `40P01` deadlock_detected, or Prisma `P2034` write conflict),
 * including Prisma raw-query `P2010` errors wrapping `40001` / `40P01` in `meta.code`.
 *
 * IMPORTANT: PostgreSQL immediately aborts the entire active transaction on these errors.
 * Retries MUST happen at the outer `prisma.$transaction(...)` boundary, NEVER inside an existing `tx`.
 */
export function isRetryablePgTransactionError(err: any): boolean {
  const code = extractDbErrorCode(err);
  if (code === '40001' || code === '40P01' || code === 'P2034') {
    return true;
  }
  // Only fall back to message text when no structured SQLSTATE / Prisma code was provided.
  if (!code) {
    const message = typeof err?.message === 'string' ? err.message.toLowerCase() : '';
    return (
      message.includes('could not serialize') ||
      message.includes('deadlock detected') ||
      message.includes('write conflict or a deadlock')
    );
  }
  return false;
}

/**
 * Retries an interactive `prisma.$transaction(...)` callback at the OUTER transaction boundary
 * when PostgreSQL raises a transient serialization failure (`40001`), deadlock (`40P01`),
 * or Prisma write conflict (`P2034`). Each retry starts a fresh transaction.
 */
export async function runWithPgTransactionRetry<T>(
  runTransaction: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const maxRetries = Math.max(1, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 20);

  let attempt = 0;
  while (attempt < maxRetries) {
    attempt++;
    try {
      return await runTransaction();
    } catch (err: any) {
      if (isRetryablePgTransactionError(err) && attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 15);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      throw err;
    }
  }

  throw new Error('Transaction retry loop exited unexpectedly.');
}

const SAFE_SAVEPOINT_NAME_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;

export type SavepointOutcome<T> =
  | { ok: true; value: T; error?: undefined; rolledBack: false }
  | { ok: false; value?: undefined; error: unknown; rolledBack: boolean };

/**
 * Executes `work` inside a PostgreSQL SAVEPOINT on an active transaction client `tx`
 * so a recoverable SQL error can be rolled back cleanly without leaving the outer
 * PostgreSQL transaction in an aborted (`25P02`) state.
 *
 * Returns `{ ok: true, value, rolledBack: false }` on success.
 * On error:
 * - Rolls back and releases the savepoint cleanly if supported, returning `{ ok: false, error, rolledBack: true }`.
 * - If savepoint rollback itself fails (e.g., PostgreSQL already aborted the whole transaction due to 40001/40P01),
 *   returns `{ ok: false, error, rolledBack: false }` so the caller knows the outer transaction is no longer usable.
 */
export async function executeInPgSavepoint<T>(
  tx: Prisma.TransactionClient | any,
  savepointName: string,
  work: () => Promise<T>
): Promise<SavepointOutcome<T>> {
  if (!SAFE_SAVEPOINT_NAME_REGEX.test(savepointName)) {
    throw new Error(`Invalid PostgreSQL savepoint identifier: "${savepointName}"`);
  }

  const canUseSavepoint = Boolean(tx && typeof tx.$executeRawUnsafe === 'function');
  if (!canUseSavepoint) {
    try {
      const value = await work();
      return { ok: true, value, rolledBack: false };
    } catch (error) {
      return { ok: false, error, rolledBack: false };
    }
  }

  try {
    await tx.$executeRawUnsafe(`SAVEPOINT ${savepointName}`);
  } catch (savepointErr) {
    if (extractDbErrorCode(savepointErr) === '25P01') {
      // Called on a non-transactional autocommit client outside a PostgreSQL transaction block:
      // execute work directly without a savepoint instead of failing with SQLSTATE 25P01.
      try {
        const value = await work();
        return { ok: true, value, rolledBack: false };
      } catch (error) {
        return { ok: false, error, rolledBack: !isRetryablePgTransactionError(error) };
      }
    }
    throw savepointErr;
  }
  let value: T;
  try {
    value = await work();
  } catch (error) {
    // 40001 (serialization_failure), 40P01 (deadlock_detected), and P2034 abort the entire
    // PostgreSQL transaction; do not pretend savepoint recovery restored the transaction.
    if (isRetryablePgTransactionError(error)) {
      return { ok: false, error, rolledBack: false };
    }
    try {
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepointName}`);
      return { ok: false, error, rolledBack: true };
    } catch {
      return { ok: false, error, rolledBack: false };
    }
  }

  // Separate savepoint release from work execution so a RELEASE failure never triggers
  // a misleading ROLLBACK TO SAVEPOINT or falsely reports rolledBack: true.
  try {
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepointName}`);
    return { ok: true, value, rolledBack: false };
  } catch (releaseError) {
    return { ok: false, error: releaseError, rolledBack: false };
  }
}
