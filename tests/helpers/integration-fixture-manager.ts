import crypto from 'crypto';
import net from 'net';
import type { PrismaClient } from '@prisma/client';
import { EXCLUDED_EPHEMERAL_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';

export const INTEGRATION_TEST_PORT = 5434;
export const INTEGRATION_TEST_DB_NAME = 'core_erp_integration_test';
export const APPROVED_INTEGRATION_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Protected database names that integration tests must NEVER target.
 */
export const FORBIDDEN_INTEGRATION_DB_NAMES = new Set([
  'core_erp',
  'core_erp_dev',
  'core_erp_prod',
  'core_erp_test',
  'core_erp_staging',
  'core_erp_shadow',
  'postgres',
  'production',
  'development',
  'staging',
]);

/**
 * Legacy fixed-UUID prefix previously used by unsafe fixtures.
 * Rejected proactively so fixed colliding tenant/user fixtures cannot regress.
 */
const FORBIDDEN_FIXED_UUID_PREFIX = '00000000-0000-4000-a000-';

let globalFixtureSequence = 0;

function nextFixtureSequence(): number {
  globalFixtureSequence += 1;
  return globalFixtureSequence;
}

export interface IntegrationTargetValidationInput {
  integrationMode?: string;
  testDatabaseUrl?: string;
  databaseUrl?: string;
  suiteLabel?: string;
}

export type IntegrationTargetValidationResult =
  | {
      status: 'blocked';
      reason: string;
    }
  | {
      status: 'valid';
      cleanedUrl: string;
      host: string;
      port: number;
      databaseName: string;
    };

/**
 * Strictly validates that integration tests ONLY target the dedicated local
 * PostgreSQL 16 integration database (`localhost` / `127.0.0.1`, port `5434`,
 * database `core_erp_integration_test`) with `COREERP_INTEGRATION_TEST_MODE=true`
 * and `DATABASE_URL` completely unset.
 *
 * Security invariants:
 * - Never includes raw URLs or credentials in error messages.
 * - Throws `[SECURITY FATAL]` on any misconfigured or non-integration target.
 * - Returns `{ status: 'blocked', reason }` only when integration mode is not enabled
 *   or `TEST_DATABASE_URL` is absent.
 */
export function validateIntegrationDatabaseTarget(
  input: IntegrationTargetValidationInput
): IntegrationTargetValidationResult {
  const suiteLabel = input.suiteLabel || 'PostgreSQL 16 integration test';
  const isIntegrationMode = input.integrationMode === 'true';
  const cleanedUrl = input.testDatabaseUrl?.trim().replace(/^["']|["']$/g, '') || '';

  if (!isIntegrationMode || cleanedUrl === '') {
    return {
      status: 'blocked',
      reason:
        `[BLOCKED / NOT RUN] ${suiteLabel} requires explicit ` +
        `COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting ` +
        `localhost:${INTEGRATION_TEST_PORT}/${INTEGRATION_TEST_DB_NAME}.`,
    };
  }

  // Reject ANY defined DATABASE_URL in integration mode to prevent split-brain routing.
  if (input.databaseUrl && input.databaseUrl.trim() !== '') {
    throw new Error(
      '[SECURITY FATAL] Integration test refused: Conflicting DATABASE_URL detected in integration test mode. DATABASE_URL must remain unset.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(cleanedUrl);
  } catch {
    throw new Error('[SECURITY FATAL] Invalid database URL format for TEST_DATABASE_URL.');
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      '[SECURITY FATAL] Forbidden database protocol in TEST_DATABASE_URL. PostgreSQL is required.'
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!APPROVED_INTEGRATION_HOSTS.has(host)) {
    throw new Error(
      '[SECURITY FATAL] Integration test refused: Unapproved host in TEST_DATABASE_URL. ' +
        'Remote and production hosts are strictly forbidden. Expected localhost or 127.0.0.1.'
    );
  }

  // Omitting port defaults PostgreSQL to 5432; enforce explicit port 5434.
  const effectivePort = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isFinite(effectivePort) || effectivePort !== INTEGRATION_TEST_PORT) {
    throw new Error(
      `[SECURITY FATAL] Integration test refused: Dedicated integration test must run on port ${INTEGRATION_TEST_PORT}.`
    );
  }

  const databaseName = parsed.pathname.replace(/^\//, '').split('?')[0];
  if (FORBIDDEN_INTEGRATION_DB_NAMES.has(databaseName.toLowerCase())) {
    throw new Error(
      '[SECURITY FATAL] Integration test refused: Target database matches a protected development, test, staging, shadow, or production database.'
    );
  }

  if (databaseName !== INTEGRATION_TEST_DB_NAME) {
    throw new Error(
      `[SECURITY FATAL] Integration test refused: Dedicated database name must strictly be "${INTEGRATION_TEST_DB_NAME}".`
    );
  }

  return {
    status: 'valid',
    cleanedUrl,
    host,
    port: effectivePort,
    databaseName,
  };
}

export interface IntegrationDbReadinessState {
  isDbConnected: boolean;
  blockedReason?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Guarantees that a database integration test can NEVER silently return and report
 * as PASSED when PostgreSQL 16 setup was skipped, blocked, or failed:
 * - In explicit integration mode (`COREERP_INTEGRATION_TEST_MODE === 'true'`), throws
 *   a hard failure so CI and `npm run test:integration*` fail closed.
 * - Outside explicit integration mode, invokes `ctx.skip(...)` so Vitest explicitly
 *   marks the test SKIPPED rather than PASSED.
 */
export function assertIntegrationDbReady(
  ctx: { skip: (note?: string) => void },
  state: IntegrationDbReadinessState
): void {
  if (state.isDbConnected) {
    return;
  }
  const reason =
    state.blockedReason?.trim() ||
    'PostgreSQL 16 integration database is not connected or failed pre-flight validation.';
  const activeEnv = state.env ?? process.env;
  if (activeEnv.COREERP_INTEGRATION_TEST_MODE === 'true') {
    throw new Error(`[INTEGRATION DB SETUP FAILED] ${reason}`);
  }
  ctx.skip(`[BLOCKED / NOT RUN] ${reason}`);
}

export interface CrashWorkerExitResult {
  signal: NodeJS.Signals | null;
  code: number | null;
  stdout: string;
  stderr?: string;
}

/**
 * Verifies genuine uncatchable hard-termination of a child-process crash worker.
 *
 * - On POSIX (Linux/macOS): `process.kill(pid, 'SIGKILL')` delivers kernel `SIGKILL`,
 *   so Node reports `{ signal: 'SIGKILL', code: null }`.
 * - On Windows (`win32`): Node/libuv implements `process.kill(pid, 'SIGKILL')` via
 *   Win32 `TerminateProcess(handle, 1)`, so there is no POSIX signal and Node reports
 *   `{ signal: null, code: 1 }`.
 * - Clean exits (`code === 0`), worker error exits (`code === 2`, `code === 3`,
 *   fallback `code === 137`), and missing boundary markers are always rejected.
 */
export function assertHardCrashTermination(
  result: CrashWorkerExitResult,
  boundary: string,
  platform: NodeJS.Platform = process.platform
): void {
  const expectedMarker = `SIGKILL_BOUNDARY_HIT:${boundary}`;
  if (!result.stdout.includes(expectedMarker)) {
    throw new Error(
      `Crash worker for boundary "${boundary}" did not emit marker "${expectedMarker}". ` +
        `Exit code=${String(result.code)}, signal=${String(result.signal)}` +
        (result.stderr ? `, stderr=${result.stderr.slice(0, 500)}` : '')
    );
  }
  if (platform === 'win32') {
    if (result.signal !== null || result.code !== 1) {
      throw new Error(
        `Expected Windows hard termination (signal=null, code=1) via TerminateProcess for boundary "${boundary}", ` +
          `received signal=${String(result.signal)}, code=${String(result.code)}.`
      );
    }
    return;
  }
  if (result.signal !== 'SIGKILL') {
    throw new Error(
      `Expected POSIX SIGKILL termination for boundary "${boundary}", ` +
        `received signal=${String(result.signal)}, code=${String(result.code)}.`
    );
  }
}

export interface WipeModelDescriptor {
  modelName: string;
  delegateName: string;
  scope: 'company_root' | 'direct_company_id' | 'parent_relation';
  parentRelationName?: string;
}

/**
 * Atomically deletes all records belonging to `companyId` in strict reverse FK order
 * inside a single Prisma transaction.
 *
 * Test-only cleanup helper that preserves all production constraints (`AuditLog_companyId_fkey`
 * `ON DELETE RESTRICT`, `AuditLog_userId_fkey`, self-referencing FKs) by:
 * 1. Acquiring a top-down `FOR UPDATE` row lock on `"Company"` (matching `RestoreService`
 *    lock ordering to prevent concurrent `AuditLog` FK inserts during teardown).
 * 2. Clearing self-referencing FKs (`AccountGroup.parentGroupId`, `JournalEntry.reversalOfId`)
 *    before deleting rows in those tables.
 * 3. Scoping `parent_relation` models (`QuotationLine`, `InvoiceLine`) strictly to `companyId`
 *    rather than performing unscoped global `deleteMany({})`.
 * 4. Deleting `AuditLog` rows strictly before `User` and `Company` (and repeating a scoped
 *    `auditLog.deleteMany` guard immediately before `user`/`company` inside the same transaction).
 */
export async function wipeCompanyRecordsAtomically(
  db: PrismaClient,
  companyId: string,
  orderedModels: readonly WipeModelDescriptor[],
  options?: { timeoutMs?: number }
): Promise<void> {
  const reverseModels = [...orderedModels].reverse();

  const runDeletes = async (tx: Record<string, any>) => {
    // Lock target Company row top-down so concurrent FK inserts block cleanly until commit.
    if (typeof tx.$queryRawUnsafe === 'function') {
      await tx.$queryRawUnsafe('SELECT id FROM "Company" WHERE id = $1::uuid FOR UPDATE', companyId);
    }

    const deleteAuditLogsForCompany = async () => {
      if (tx.auditLog?.deleteMany) {
        await tx.auditLog.deleteMany({ where: { companyId } });
      }
    };

    for (const ephemeral of EXCLUDED_EPHEMERAL_COMPANY_MODELS) {
      const ephemeralDelegate = tx[ephemeral.delegateName];
      if (ephemeralDelegate?.deleteMany) {
        await ephemeralDelegate.deleteMany({ where: { companyId } });
      }
    }

    for (const desc of reverseModels) {
      const delegate = tx[desc.delegateName];
      if (!delegate?.deleteMany) continue;

      if (desc.modelName === 'AccountGroup' && delegate.updateMany) {
        await delegate.updateMany({ where: { companyId }, data: { parentGroupId: null } });
      } else if (desc.modelName === 'JournalEntry' && delegate.updateMany) {
        await delegate.updateMany({ where: { companyId }, data: { reversalOfId: null } });
      }

      if (desc.modelName === 'User' || desc.modelName === 'Company') {
        await deleteAuditLogsForCompany();
      }

      if (desc.scope === 'company_root' || desc.modelName === 'Company') {
        await delegate.deleteMany({ where: { id: companyId } });
      } else if (desc.scope === 'parent_relation') {
        if (!desc.parentRelationName) {
          throw new Error(
            `[FIXTURE SAFETY VIOLATION] Missing parentRelationName for model "${desc.modelName}".`
          );
        }
        await delegate.deleteMany({ where: { [desc.parentRelationName]: { companyId } } });
      } else {
        await delegate.deleteMany({ where: { companyId } });
      }
    }
  };

  if (typeof db.$transaction === 'function') {
    await db.$transaction(
      async (tx) => {
        await runDeletes(tx as unknown as Record<string, any>);
      },
      { timeout: options?.timeoutMs ?? 30_000 }
    );
  } else {
    await runDeletes(db as unknown as Record<string, any>);
  }
}

/**
 * Probes TCP reachability for the dedicated local integration PostgreSQL endpoint
 * before attempting Prisma `$connect()`.
 */
export function checkTcpPortReachable(
  host: string,
  port: number,
  timeoutMs = 1000
): Promise<{ reachable: boolean; code?: string }> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (result: { reachable: boolean; code?: string }) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(result);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ reachable: true }));
    socket.once('timeout', () => finish({ reachable: false, code: 'TIMEOUT' }));
    socket.once('error', (err: NodeJS.ErrnoException) =>
      finish({ reachable: false, code: err.code || 'SOCKET_ERROR' })
    );
    socket.connect(port, host);
  });
}

export interface UniqueFixtureIdentifiers {
  runToken: string;
  sequence: number;
  companyId: string;
  companyCode: string;
  userId: string;
  userEmail: string;
  employeeId: string;
  employeeCode: string;
  terminalId: string;
  deviceSerialNumber: string;
}

/**
 * Generates collision-proof, per-run unique identifiers for test-owned fixtures.
 * Uses `crypto.randomUUID()` combined with a monotonic sequence number so rapid
 * sequential or concurrent runs can never collide on IDs, codes, emails, or serials.
 */
export function generateUniqueFixtureIdentifiers(prefix = 'INT'): UniqueFixtureIdentifiers {
  const sanitizedPrefix =
    prefix
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6) || 'INT';
  const sequence = nextFixtureSequence();
  const companyId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const employeeId = crypto.randomUUID();
  const terminalId = crypto.randomUUID();

  const shortToken = `${companyId.slice(0, 8)}-${sequence.toString(36)}`;
  const compactToken = `${companyId.replace(/-/g, '').slice(0, 10)}${sequence.toString(36)}`.toUpperCase();

  return {
    runToken: shortToken,
    sequence,
    companyId,
    companyCode: `${sanitizedPrefix}-${compactToken}`,
    userId,
    userEmail: `${sanitizedPrefix.toLowerCase()}-${userId.slice(0, 8)}-${sequence}@coreerp.local`,
    employeeId,
    employeeCode: `EMP-${employeeId.slice(0, 8)}-${sequence}`,
    terminalId,
    deviceSerialNumber: `INT-${sanitizedPrefix}-${terminalId.slice(0, 8)}-${sequence}`,
  };
}

function assertNotFixedFixtureUuid(id: string, fieldName: string): void {
  if (id.toLowerCase().startsWith(FORBIDDEN_FIXED_UUID_PREFIX)) {
    throw new Error(
      `[FIXTURE SAFETY VIOLATION] Refusing fixed legacy UUID for ${fieldName}. ` +
        'Integration tests must generate unique per-run identifiers.'
    );
  }
}

export interface OwnedCleanupStep {
  label: string;
  run: () => Promise<unknown>;
}

/**
 * Executes an explicit foreign-key-ordered sequence of cleanup operations for a
 * single test-owned tenant. Collects EVERY error instead of swallowing failures
 * or aborting early, and returns the formatted error list.
 */
export async function runOwnedCleanupSteps(
  ownerLabel: string,
  steps: OwnedCleanupStep[]
): Promise<string[]> {
  const errors: string[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${ownerLabel} -> ${step.label}: ${message}`);
    }
  }
  return errors;
}

/**
 * Safely disconnects one or more Prisma clients independently and collects any
 * disconnect errors rather than swallowing them in empty `catch {}` blocks.
 */
export async function disconnectIntegrationClients(
  clients: Array<{
    label: string;
    client: Pick<PrismaClient, '$disconnect'> | null | undefined;
  }>
): Promise<string[]> {
  const errors: string[] = [];
  for (const entry of clients) {
    if (!entry.client) continue;
    try {
      await entry.client.$disconnect();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${entry.label}.$disconnect failed: ${message}`);
    }
  }
  return errors;
}

/**
 * Throws a consolidated `[INTEGRATION CLEANUP FAILED]` error whenever any
 * fixture deletion or client disconnect error occurred.
 */
export function throwIfCleanupErrors(errors: string[], contextLabel?: string): void {
  if (errors.length === 0) return;
  const header = contextLabel
    ? `[INTEGRATION CLEANUP FAILED] (${contextLabel}) ${errors.length} error(s) occurred while cleaning up test fixtures:`
    : `[INTEGRATION CLEANUP FAILED] ${errors.length} error(s) occurred while cleaning up test fixtures:`;
  throw new Error(`${header}\n${errors.map((e) => `  - ${e}`).join('\n')}`);
}

export interface FixturePrismaSubset {
  company: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  user: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  companyBankAccount?: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  biometricTerminal?: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  employee?: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  shift?: {
    create: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  rawPunchLog?: {
    create?: (args: any) => Promise<any>;
    deleteMany: (args: any) => Promise<any>;
  };
  companySetting?: {
    deleteMany: (args: any) => Promise<any>;
  };
  companySettingsChangeRequest?: {
    deleteMany: (args: any) => Promise<any>;
  };
  attendanceInterval?: {
    deleteMany: (args: any) => Promise<any>;
  };
  attendancePunchEvent?: {
    deleteMany: (args: any) => Promise<any>;
  };
  attendance?: {
    deleteMany: (args: any) => Promise<any>;
  };
  payslip?: {
    deleteMany: (args: any) => Promise<any>;
  };
  payrollPeriod?: {
    deleteMany: (args: any) => Promise<any>;
  };
  salaryRevision?: {
    deleteMany: (args: any) => Promise<any>;
  };
  leaveRequest?: {
    deleteMany: (args: any) => Promise<any>;
  };
  leaveType?: {
    deleteMany: (args: any) => Promise<any>;
  };
  notificationUserState?: {
    deleteMany: (args: any) => Promise<any>;
  };
  notification?: {
    deleteMany: (args: any) => Promise<any>;
  };
  pushSubscription?: {
    deleteMany: (args: any) => Promise<any>;
  };
  rolePermission?: {
    deleteMany: (args: any) => Promise<any>;
  };
  employeeWorkPolicyRevision?: {
    deleteMany: (args: any) => Promise<any>;
  };
  auditLog?: {
    deleteMany: (args: any) => Promise<any>;
  };
}

export interface CreateCompanyFixtureInput {
  id?: string;
  code?: string;
  name: string;
  legalName?: string;
  currency?: string;
  timezone?: string;
}

export interface CreateUserFixtureInput {
  id?: string;
  companyId: string;
  email?: string;
  fullName: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
  passwordHash?: string;
  isActive?: boolean;
  tokenVersion?: number;
}

export interface CreateBankAccountFixtureInput {
  id?: string;
  companyId: string;
  bankName: string;
  accountHolderName: string;
  accountNumber: string;
  isDefault?: boolean;
  isActive?: boolean;
}

export interface CreateBiometricTerminalFixtureInput {
  id?: string;
  companyId: string;
  deviceSerialNumber?: string;
  name: string;
  terminalModel?: string;
  apiKeyHash: string;
  apiKeyPrefix: string;
  registeredByUserId: string;
  isActive?: boolean;
}

export interface CleanupScopeOptions {
  /**
   * Include service-generated side-effect tables (such as `auditLog`, `companySetting`,
   * `rawPunchLog`, `attendance*`, etc.) scoped strictly to the newly created owned
   * `companyIds`. Defaults to `true`.
   */
  includeOwnedTenantSideEffects?: boolean;
  /**
   * If true, returns collected errors instead of throwing immediately so callers
   * (e.g. `afterAll`) can merge them with disconnect errors before throwing.
   * Defaults to `false` (throws immediately on any cleanup failure).
   */
  returnErrors?: boolean;
}

/**
 * Ownership-tracked fixture scope for a single integration test (or isolated
 * sub-scenario). Guarantees:
 * 1. Every created fixture uses unique generated identifiers (never fixed IDs).
 * 2. Fixtures are created via `.create()` (never `.upsert()` reusing pre-existing data).
 * 3. Ownership is recorded immediately so partial fixture creation failures still
 *    clean up already-created records cleanly.
 * 4. Cleanup deletes ONLY records owned by this scope in explicit foreign-key-safe
 *    order, NEVER performs pre-test destructive deletes, NEVER truncates tables,
 *    and NEVER swallows cleanup errors.
 */
export class IntegrationFixtureScope {
  readonly label: string;
  readonly tokens: UniqueFixtureIdentifiers;

  private readonly ownedCompanyIds = new Set<string>();
  private readonly ownedUserIds = new Set<string>();
  private readonly ownedBankAccountIds = new Set<string>();
  private readonly ownedTerminalIds = new Set<string>();
  private readonly ownedEmployeeIds = new Set<string>();
  private readonly ownedShiftIds = new Set<string>();
  private readonly ownedRawPunchLogIds = new Set<string>();

  constructor(prefix = 'INT', label?: string) {
    this.tokens = generateUniqueFixtureIdentifiers(prefix);
    this.label = label || `${prefix}:${this.tokens.runToken}`;
  }

  getTrackedSnapshot() {
    return {
      companyIds: Array.from(this.ownedCompanyIds),
      userIds: Array.from(this.ownedUserIds),
      bankAccountIds: Array.from(this.ownedBankAccountIds),
      terminalIds: Array.from(this.ownedTerminalIds),
      employeeIds: Array.from(this.ownedEmployeeIds),
      shiftIds: Array.from(this.ownedShiftIds),
      rawPunchLogIds: Array.from(this.ownedRawPunchLogIds),
    };
  }

  hasTrackedRecords(): boolean {
    return (
      this.ownedCompanyIds.size > 0 ||
      this.ownedUserIds.size > 0 ||
      this.ownedBankAccountIds.size > 0 ||
      this.ownedTerminalIds.size > 0 ||
      this.ownedEmployeeIds.size > 0 ||
      this.ownedShiftIds.size > 0 ||
      this.ownedRawPunchLogIds.size > 0
    );
  }

  trackCompanyId(id: string): void {
    assertNotFixedFixtureUuid(id, 'company.id');
    this.ownedCompanyIds.add(id);
  }

  trackUserId(id: string): void {
    assertNotFixedFixtureUuid(id, 'user.id');
    this.ownedUserIds.add(id);
  }

  trackBankAccountId(id: string): void {
    assertNotFixedFixtureUuid(id, 'companyBankAccount.id');
    this.ownedBankAccountIds.add(id);
  }

  trackTerminalId(id: string): void {
    assertNotFixedFixtureUuid(id, 'biometricTerminal.id');
    this.ownedTerminalIds.add(id);
  }

  trackEmployeeId(id: string): void {
    assertNotFixedFixtureUuid(id, 'employee.id');
    this.ownedEmployeeIds.add(id);
  }

  trackShiftId(id: string): void {
    assertNotFixedFixtureUuid(id, 'shift.id');
    this.ownedShiftIds.add(id);
  }

  trackRawPunchLogId(id: string): void {
    assertNotFixedFixtureUuid(id, 'rawPunchLog.id');
    this.ownedRawPunchLogIds.add(id);
  }

  async createCompany<T = any>(
    client: FixturePrismaSubset,
    input: CreateCompanyFixtureInput
  ): Promise<T> {
    const id = input.id ?? (this.ownedCompanyIds.size === 0 ? this.tokens.companyId : crypto.randomUUID());
    assertNotFixedFixtureUuid(id, 'company.id');
    const code =
      input.code ??
      (this.ownedCompanyIds.size === 0
        ? this.tokens.companyCode
        : `${this.tokens.companyCode.split('-')[0]}-${id.replace(/-/g, '').slice(0, 10).toUpperCase()}`);

    const created = await client.company.create({
      data: {
        id,
        code,
        name: input.name,
        ...(input.legalName !== undefined ? { legalName: input.legalName } : {}),
        currency: input.currency ?? 'USD',
        timezone: input.timezone ?? 'UTC',
      },
    });
    this.ownedCompanyIds.add(created?.id ?? id);
    return created;
  }

  async createUser<T = any>(
    client: FixturePrismaSubset,
    input: CreateUserFixtureInput
  ): Promise<T> {
    const id = input.id ?? (this.ownedUserIds.size === 0 ? this.tokens.userId : crypto.randomUUID());
    assertNotFixedFixtureUuid(id, 'user.id');
    const email =
      input.email ??
      (this.ownedUserIds.size === 0
        ? this.tokens.userEmail
        : `user-${id.slice(0, 8)}-${nextFixtureSequence()}@coreerp.local`);

    const created = await client.user.create({
      data: {
        id,
        companyId: input.companyId,
        email,
        fullName: input.fullName,
        role: input.role,
        isActive: input.isActive ?? true,
        ...(input.tokenVersion !== undefined ? { tokenVersion: input.tokenVersion } : {}),
        passwordHash:
          input.passwordHash ?? '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
      },
    });
    this.ownedUserIds.add(created?.id ?? id);
    return created;
  }

  async createCompanyBankAccount<T = any>(
    client: FixturePrismaSubset,
    input: CreateBankAccountFixtureInput
  ): Promise<T> {
    if (!client.companyBankAccount) {
      throw new Error('[FIXTURE ERROR] Prisma client does not expose companyBankAccount delegate.');
    }
    const id = input.id ?? crypto.randomUUID();
    assertNotFixedFixtureUuid(id, 'companyBankAccount.id');

    const created = await client.companyBankAccount.create({
      data: {
        id,
        companyId: input.companyId,
        bankName: input.bankName,
        accountHolderName: input.accountHolderName,
        accountNumber: input.accountNumber,
        isDefault: input.isDefault ?? false,
        isActive: input.isActive ?? true,
      },
    });
    this.ownedBankAccountIds.add(created?.id ?? id);
    return created;
  }

  async createBiometricTerminal<T = any>(
    client: FixturePrismaSubset,
    input: CreateBiometricTerminalFixtureInput
  ): Promise<T> {
    if (!client.biometricTerminal) {
      throw new Error('[FIXTURE ERROR] Prisma client does not expose biometricTerminal delegate.');
    }
    const id = input.id ?? (this.ownedTerminalIds.size === 0 ? this.tokens.terminalId : crypto.randomUUID());
    assertNotFixedFixtureUuid(id, 'biometricTerminal.id');
    const deviceSerialNumber =
      input.deviceSerialNumber ??
      (this.ownedTerminalIds.size === 0
        ? this.tokens.deviceSerialNumber
        : `INT-TERM-${id.slice(0, 8)}-${nextFixtureSequence()}`);

    const created = await client.biometricTerminal.create({
      data: {
        id,
        companyId: input.companyId,
        deviceSerialNumber,
        name: input.name,
        terminalModel: input.terminalModel ?? 'eSSL X2008',
        apiKeyHash: input.apiKeyHash,
        apiKeyPrefix: input.apiKeyPrefix,
        registeredByUserId: input.registeredByUserId,
        isActive: input.isActive ?? true,
      },
    });
    this.ownedTerminalIds.add(created?.id ?? id);
    return created;
  }

  /**
   * Deletes ONLY records owned by this scope in explicit foreign-key-safe order.
   * - Performs zero database operations if no records were tracked.
   * - Never deletes pre-existing unowned records.
   * - Collects all cleanup errors and throws `[INTEGRATION CLEANUP FAILED]`
   *   unless `options.returnErrors === true`.
   */
  async cleanup(
    client: FixturePrismaSubset,
    options: CleanupScopeOptions = {}
  ): Promise<string[]> {
    const includeSideEffects = options.includeOwnedTenantSideEffects !== false;
    const errors: string[] = [];

    if (!this.hasTrackedRecords()) {
      return errors;
    }

    const companyIds = Array.from(this.ownedCompanyIds);
    const bankAccountIds = Array.from(this.ownedBankAccountIds);
    const terminalIds = Array.from(this.ownedTerminalIds);
    const rawPunchLogIds = Array.from(this.ownedRawPunchLogIds);
    const employeeIds = Array.from(this.ownedEmployeeIds);
    const shiftIds = Array.from(this.ownedShiftIds);
    const userIds = Array.from(this.ownedUserIds);

    const runStep = async (
      label: string,
      fn: () => Promise<unknown>,
      onSuccess?: () => void
    ) => {
      try {
        await fn();
        onSuccess?.();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`scope=${this.label} -> ${label}: ${message}`);
      }
    };

    // 1. Service-generated side-effect rows scoped strictly to freshly created owned companies
    if (includeSideEffects && companyIds.length > 0) {
      if (client.auditLog) {
        await runStep('auditLog.deleteMany(owned companies)', () =>
          client.auditLog!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.notificationUserState) {
        await runStep('notificationUserState.deleteMany(owned companies)', () =>
          client.notificationUserState!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.notification) {
        await runStep('notification.deleteMany(owned companies)', () =>
          client.notification!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.pushSubscription) {
        await runStep('pushSubscription.deleteMany(owned companies)', () =>
          client.pushSubscription!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.attendanceInterval) {
        await runStep('attendanceInterval.deleteMany(owned companies)', () =>
          client.attendanceInterval!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.attendancePunchEvent) {
        await runStep('attendancePunchEvent.deleteMany(owned companies)', () =>
          client.attendancePunchEvent!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.attendance) {
        await runStep('attendance.deleteMany(owned companies)', () =>
          client.attendance!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.rawPunchLog) {
        await runStep('rawPunchLog.deleteMany(owned companies)', () =>
          client.rawPunchLog!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.leaveRequest) {
        await runStep('leaveRequest.deleteMany(owned companies)', () =>
          client.leaveRequest!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.leaveType) {
        await runStep('leaveType.deleteMany(owned companies)', () =>
          client.leaveType!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.payslip) {
        await runStep('payslip.deleteMany(owned companies)', () =>
          client.payslip!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.payrollPeriod) {
        await runStep('payrollPeriod.deleteMany(owned companies)', () =>
          client.payrollPeriod!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.salaryRevision) {
        await runStep('salaryRevision.deleteMany(owned companies)', () =>
          client.salaryRevision!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.companySettingsChangeRequest) {
        await runStep('companySettingsChangeRequest.deleteMany(owned companies)', () =>
          client.companySettingsChangeRequest!.deleteMany({
            where: { companyId: { in: companyIds } },
          })
        );
      }
      if (client.companySetting) {
        await runStep('companySetting.deleteMany(owned companies)', () =>
          client.companySetting!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.rolePermission) {
        await runStep('rolePermission.deleteMany(owned companies)', () =>
          client.rolePermission!.deleteMany({ where: { companyId: { in: companyIds } } })
        );
      }
      if (client.employeeWorkPolicyRevision) {
        await runStep('employeeWorkPolicyRevision.deleteMany(owned companies)', () =>
          client.employeeWorkPolicyRevision!.deleteMany({
            where: { companyId: { in: companyIds } },
          })
        );
      }
    }

    // 2. Explicitly tracked child records deleted strictly by tracked IDs
    if (rawPunchLogIds.length > 0 && client.rawPunchLog) {
      await runStep(
        'rawPunchLog.deleteMany(tracked ids)',
        () => client.rawPunchLog!.deleteMany({ where: { id: { in: rawPunchLogIds } } }),
        () => this.ownedRawPunchLogIds.clear()
      );
    }

    if (bankAccountIds.length > 0 && client.companyBankAccount) {
      await runStep(
        'companyBankAccount.deleteMany(tracked ids)',
        () => client.companyBankAccount!.deleteMany({ where: { id: { in: bankAccountIds } } }),
        () => this.ownedBankAccountIds.clear()
      );
    }

    if (terminalIds.length > 0 && client.biometricTerminal) {
      await runStep(
        'biometricTerminal.deleteMany(tracked ids)',
        () => client.biometricTerminal!.deleteMany({ where: { id: { in: terminalIds } } }),
        () => this.ownedTerminalIds.clear()
      );
    }

    if (employeeIds.length > 0 && client.employee) {
      await runStep(
        'employee.deleteMany(tracked ids)',
        () => client.employee!.deleteMany({ where: { id: { in: employeeIds } } }),
        () => this.ownedEmployeeIds.clear()
      );
    }

    if (shiftIds.length > 0 && client.shift) {
      await runStep(
        'shift.deleteMany(tracked ids)',
        () => client.shift!.deleteMany({ where: { id: { in: shiftIds } } }),
        () => this.ownedShiftIds.clear()
      );
    }

    if (userIds.length > 0) {
      await runStep(
        'user.deleteMany(tracked ids)',
        () => client.user.deleteMany({ where: { id: { in: userIds } } }),
        () => this.ownedUserIds.clear()
      );
    }

    if (companyIds.length > 0) {
      await runStep(
        'company.deleteMany(tracked ids)',
        () => client.company.deleteMany({ where: { id: { in: companyIds } } }),
        () => this.ownedCompanyIds.clear()
      );
    }

    if (!options.returnErrors) {
      throwIfCleanupErrors(errors, this.label);
    }

    return errors;
  }
}

export function createIntegrationFixtureScope(
  prefix = 'INT',
  label?: string
): IntegrationFixtureScope {
  return new IntegrationFixtureScope(prefix, label);
}

export interface PgConstraintErrorDetails {
  errName: string;
  prismaCode: string;
  pgSqlState: string;
  constraintName: string;
  errMessage: string;
  combinedText: string;
  metaJson: string;
}

export interface PgConstraintAssertionOptions {
  label: string;
  expectedConstraintName: string;
  expectedPgSqlState: string;
  expectedPrismaCode?: string;
  expectedPattern: RegExp;
}

function safeSerializeErrorMeta(meta: unknown): string {
  if (meta === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(meta, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    );
  } catch {
    return String(meta);
  }
}

/**
 * Extracts structured PostgreSQL / Prisma error fields across native Rust query-engine
 * errors (PrismaClientKnownRequestError / PrismaClientUnknownRequestError), raw SQL P2010
 * wrappers, and driverAdapterError structures without losing diagnostic context.
 */
export function inspectPgConstraintError(err: unknown): PgConstraintErrorDetails {
  const anyErr = err as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    meta?: {
      code?: unknown;
      constraint?: unknown;
      field_name?: unknown;
      message?: unknown;
      modelName?: unknown;
      driverAdapterError?: {
        cause?: {
          originalCode?: unknown;
          originalMessage?: unknown;
          constraint?: unknown;
        };
      };
    };
  };

  const errName =
    err instanceof Error ? err.name : typeof anyErr?.name === 'string' ? anyErr.name : '';
  const prismaCode = typeof anyErr?.code === 'string' ? anyErr.code : '';
  const errMessage = err instanceof Error ? err.message : String(err ?? '');

  const meta = anyErr?.meta;
  const metaCode = typeof meta?.code === 'string' ? meta.code : '';
  const adapterCode =
    typeof meta?.driverAdapterError?.cause?.originalCode === 'string'
      ? meta.driverAdapterError.cause.originalCode
      : '';
  const metaMessage = typeof meta?.message === 'string' ? meta.message : '';
  const adapterMessage =
    typeof meta?.driverAdapterError?.cause?.originalMessage === 'string'
      ? meta.driverAdapterError.cause.originalMessage
      : '';

  const rawConstraint =
    typeof meta?.constraint === 'string'
      ? meta.constraint
      : typeof meta?.field_name === 'string'
        ? meta.field_name
        : typeof meta?.driverAdapterError?.cause?.constraint === 'string'
          ? meta.driverAdapterError.cause.constraint
          : '';

  const combinedText = [errMessage, metaMessage, adapterMessage, rawConstraint]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n');

  const pgCodeFromText =
    combinedText.match(/PostgresError\s*\{[^}]*code:\s*"([0-9A-Z]{5})"/i)?.[1] ??
    combinedText.match(/\bSQLSTATE\s*[:=]?\s*([0-9A-Z]{5})\b/i)?.[1] ??
    '';

  const pgSqlState =
    metaCode ||
    adapterCode ||
    (/^[0-9A-Z]{5}$/.test(prismaCode) && !prismaCode.startsWith('P') ? prismaCode : '') ||
    pgCodeFromText;

  const constraintFromText =
    combinedText.match(
      /violates\s+(?:check|foreign key|unique)\s+constraint\s+\\?"([^"\\]+)\\?"/i
    )?.[1] ??
    combinedText.match(/constraint:\s*`([^`]+)`/i)?.[1] ??
    '';

  const constraintName = rawConstraint || constraintFromText;

  return {
    errName,
    prismaCode,
    pgSqlState,
    constraintName,
    errMessage,
    combinedText,
    metaJson: safeSerializeErrorMeta(meta),
  };
}

const RECOGNIZED_PRISMA_CONSTRAINT_ERROR_NAMES = new Set([
  'PrismaClientKnownRequestError',
  'PrismaClientUnknownRequestError',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExpectedConstraintName(
  actualConstraintName: string,
  expectedConstraintName: string
): boolean {
  const trimmedActual = actualConstraintName.trim();
  if (trimmedActual === '') {
    return true;
  }
  const anchoredPattern = new RegExp(
    `^${escapeRegExp(expectedConstraintName)}(?:\\s+\\(index\\))?$`,
    'i'
  );
  return anchoredPattern.test(trimmedActual);
}

/**
 * Strictly verifies that a database operation rejected due to the expected PostgreSQL
 * constraint (CHECK or FK). Never allows resolved promises, stale-client
 * PrismaClientValidationError, plain generic JS Errors, wrong/superstring constraint names,
 * or generic errors to pass.
 * Always emits full error diagnostics on failure instead of an opaque boolean mismatch.
 */
export async function assertPgConstraintRejection(
  promise: Promise<unknown>,
  options: PgConstraintAssertionOptions
): Promise<PgConstraintErrorDetails> {
  let caughtError: unknown;
  let didReject = false;
  try {
    await promise;
  } catch (err) {
    caughtError = err;
    didReject = true;
  }

  if (!didReject) {
    throw new Error(
      `[PG16 CONSTRAINT NOT ENFORCED] ${options.label}: expected PostgreSQL rejection for ` +
        `constraint "${options.expectedConstraintName}" (SQLSTATE ${options.expectedPgSqlState}), ` +
        'but the operation resolved without throwing.'
    );
  }

  const info = inspectPgConstraintError(caughtError);

  if (info.errName === 'PrismaClientValidationError') {
    throw new Error(
      `[PG16 CONSTRAINT STALE CLIENT / VALIDATION ERROR] ${options.label}: ` +
        'received PrismaClientValidationError instead of a real PostgreSQL constraint rejection.\n' +
        `Actual message: ${info.errMessage}`
    );
  }

  const matchesPrismaCode =
    options.expectedPrismaCode !== undefined && info.prismaCode === options.expectedPrismaCode;
  const matchesPgSqlState = info.pgSqlState === options.expectedPgSqlState;
  const hasRecognizedDbOrigin =
    RECOGNIZED_PRISMA_CONSTRAINT_ERROR_NAMES.has(info.errName) || info.pgSqlState !== '';
  const matchesPattern = hasRecognizedDbOrigin && options.expectedPattern.test(info.combinedText);

  // If Prisma/PostgreSQL reported a concrete constraint name, require an anchored exact match
  // (allowing only Prisma's documented optional " (index)" suffix) so unrelated or superstring
  // FK/CHECK constraint names can never falsely satisfy the assertion.
  const constraintMatchesWhenReported = matchesExpectedConstraintName(
    info.constraintName,
    options.expectedConstraintName
  );

  if ((!matchesPrismaCode && !matchesPgSqlState && !matchesPattern) || !constraintMatchesWhenReported) {
    throw new Error(
      `[PG16 CONSTRAINT ASSERTION FAILED] ${options.label}\n` +
        `Expected: constraint="${options.expectedConstraintName}", pgSqlState="${options.expectedPgSqlState}", ` +
        `prismaCode="${options.expectedPrismaCode ?? 'none'}", pattern=${String(options.expectedPattern)}\n` +
        `Actual: name="${info.errName || 'unknown'}", prismaCode="${info.prismaCode || 'none'}", ` +
        `pgSqlState="${info.pgSqlState || 'none'}", constraint="${info.constraintName || 'none'}", ` +
        `meta=${info.metaJson}\n` +
        `Message: ${info.errMessage}`
    );
  }

  return info;
}

