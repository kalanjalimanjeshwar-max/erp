import crypto from 'node:crypto';
import { Prisma, PrismaClient, Role } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import { sanitizeSensitiveText } from './audit.service.js';
import type { BackupArchiveLimits, BackupScryptParams } from '../security/backup-crypto.service.js';
import {
  BACKUP_COMPANY_MODELS,
  BackupModelDescriptor,
  EXCLUDED_EPHEMERAL_COMPANY_MODELS,
} from './backup-schema-registry.js';
import {
  BackupStorageRootConfig,
  BackupStorageService,
} from './backup-storage.service.js';
import {
  BACKUP_HISTORY_SETTING_KEY,
  BackupActorContext,
  BackupService,
  BackupServiceError,
  CompanyStateWatermark,
  computeCompanyBackupAdvisoryLockKeys,
  computeCompanyStateWatermarkInTx,
} from './backup.service.js';
import {
  RestoreAccountingVerificationError,
  RestoreAccountingVerificationReport,
  RestoreAccountingVerifier,
} from './restore-accounting-verifier.service.js';
import {
  PromoteFileOptions,
  RestoreFileError,
  StagedCompanyFileRestore,
  StagedFileRestoreSummary,
} from './restore-file.service.js';
import {
  RestoreJournalError,
  RestoreJournalRecord,
  RestoreJournalService,
} from './restore-journal.service.js';
import { RestoreReconcilerService } from './restore-reconciler.service.js';
import {
  RestoreValidationError,
  RestoreValidationSummary,
  RestoreValidatorService,
  ValidatedRestoreBundle,
} from './restore-validator.service.js';
import {
  acquireFreshInstallBootstrapAdvisoryLock,
  computeFreshInstallBootstrapLockKeys,
  withFreshInstallBootstrapLock,
} from './setup.service.js';

/**
 * CoreERP Atomic & Crash-Recoverable Restore Engine (Phase 11C — Remediated)
 *
 * Security, Crash-Consistency & Atomicity Guarantees:
 * - Pre-restore validation ALWAYS runs before any database write or live file change.
 * - Startup & pre-flight reconciliation gate blocks backup/restore if any unresolved or corrupt
 *   restore journal exists (`UNRESOLVED_RESTORE_JOURNAL`, 409).
 * - Commit-First + Durable Journal + Post-Commit Roll-Forward File Promotion:
 *   1. Stage files durably (`fsync` + on-disk SHA-256) in same-filesystem `.restore-tmp/`.
 *   2. Write durable `PREPARED` journal (`fsync` + dir `fsync`) under `<storageRoot>/.restore-journal/`.
 *   3. Execute single atomic PostgreSQL transaction restoring all 53 company-scoped models, running
 *      read-only `RestoreAccountingVerifier`, recording the durable commit witness
 *      `AuditLog(action='COMPANY_RESTORE_COMPLETED', entity='CompanyRestore', entityId=restoreId)`,
 *      and COMMITTING PostgreSQL BEFORE any live filesystem mutation.
 *   4. Transition journal `PROMOTING` -> promote `receipts` & `branding` (with `commitAlreadyPersisted: true`)
 *      -> transition journal `COMPLETED` -> clean up run dirs -> remove resolved journal.
 *   5. Any crash (`SIGKILL`/OOM/power loss) or post-commit filesystem error (`EBUSY`/`EACCES`)
 *      leaves durable journal + staged/rollback artifacts intact so `RestoreReconcilerService`
 *      deterministically rolls forward (if witness committed) or cleans staging (if uncommitted).
 * - Fresh Installation Recovery shares the exact in-process + PostgreSQL advisory lock namespace
 *   with `SetupService.bootstrapInitialSetup()`.
 * - Existing Company Restore verifies a live active `SUPER_ADMIN` in PostgreSQL both before the
 *   safety backup and inside the locked restore transaction, holds ONE continuous exclusive company
 *   lock spanning safety backup -> verify -> parse/stage -> restore tx -> file promotion, and verifies
 *   a deterministic `CompanyStateWatermark` inside the restore transaction (`409 CONCURRENT_MODIFICATION_DETECTED`).
 * - Privileged `testHooks` are strictly prohibited whenever `NODE_ENV !== 'test'`.
 */

const RESTORE_TX_MAX_WAIT_MS = 15_000;
const RESTORE_TX_TIMEOUT_MS = 180_000;
const BULK_INSERT_CHUNK_SIZE = 500;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RestoreErrorCode =
  | 'FRESH_INSTALL_NOT_ELIGIBLE'
  | 'UNAUTHORIZED_RESTORE'
  | 'CONFIRMATION_REQUIRED'
  | 'COMPANY_NOT_FOUND'
  | 'COMPANY_MISMATCH'
  | 'GLOBAL_UNIQUE_CONFLICT'
  | 'CONCURRENT_MODIFICATION_DETECTED'
  | 'UNRESOLVED_RESTORE_JOURNAL'
  | 'SAFETY_BACKUP_FAILED'
  | 'RESTORE_IN_PROGRESS'
  | 'RESTORE_LOCK_UNAVAILABLE'
  | 'ACCOUNTING_INTEGRITY_VIOLATION'
  | 'RESTORE_CONSTRAINT_PARITY_FAILED'
  | 'FILE_RESTORE_FAILED'
  | 'FILE_PROMOTION_PENDING_RECOVERY'
  | 'RESTORE_COMMIT_OUTCOME_UNCERTAIN'
  | 'RESTORE_TRANSACTION_FAILED';

export interface RestoreFailureContext {
  restoreId?: string;
  safetyBackupId?: string | null;
  safetyBackupArchivePath?: string | null;
  recoveryProcedure?: string[];
  details?: Record<string, unknown>;
}

export class RestoreServiceError extends Error {
  public readonly code: RestoreErrorCode;
  public readonly statusCode: number;
  public readonly restoreId?: string;
  public readonly safetyBackupId?: string | null;
  public readonly safetyBackupArchivePath?: string | null;
  public readonly recoveryProcedure: string[];
  public readonly details?: Record<string, unknown>;

  constructor(
    code: RestoreErrorCode,
    message: string,
    statusCode = 400,
    context?: RestoreFailureContext
  ) {
    super(message);
    this.name = 'RestoreServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.restoreId = context?.restoreId;
    this.safetyBackupId = context?.safetyBackupId ?? null;
    this.safetyBackupArchivePath = context?.safetyBackupArchivePath ?? null;
    this.recoveryProcedure = context?.recoveryProcedure ?? [];
    this.details = context?.details;
  }
}

export interface RestoreActorContext extends BackupActorContext {
  role: Role;
  userId: string;
}

export type ValidateRestoreParams =
  | {
      mode: 'EXISTING_COMPANY';
      actor: RestoreActorContext;
      expectedCompanyId: string;
      archivePath: string;
      passphrase: string;
      requireActiveSuperAdmin?: boolean;
      limits?: Partial<BackupArchiveLimits>;
      prismaClient?: PrismaClient;
    }
  | {
      mode: 'FRESH_INSTALL';
      archivePath: string;
      passphrase: string;
      expectedCompanyId?: string;
      requireActiveSuperAdmin?: boolean;
      limits?: Partial<BackupArchiveLimits>;
      prismaClient?: PrismaClient;
    };

export interface RestoreTestHooks {
  /** Test-only hook invoked inside the DB tx right before RestoreAccountingVerifier. */
  onBeforeAccountingVerify?: (tx: Prisma.TransactionClient) => Promise<void> | void;
  /** Test-only hook invoked after durable PREPARED journal write and before DB transaction begins. */
  onAfterJournalPreparedBeforeCommit?: (context: { restoreId: string; companyId: string }) => Promise<void> | void;
  /** Test-only hook invoked after DB COMMIT succeeds and before post-commit file promotion starts. */
  onAfterDbCommitBeforeFilePromote?: (context: { restoreId: string; companyId: string }) => Promise<void> | void;
  /** Test-only hook invoked immediately before each area is promoted to live storage. */
  onBeforeFilePromote?: PromoteFileOptions['onBeforePromoteArea'];
  /** Test-only hook invoked immediately after each area is promoted to live storage. */
  onAfterFilePromoteArea?: PromoteFileOptions['onAfterPromoteArea'];
  /** Test-only hook invoked after all areas are promoted and journal is COMPLETED, before cleanup. */
  onAfterAllFilesPromotedBeforeCleanup?: (context: { restoreId: string; companyId: string }) => Promise<void> | void;
  /** Test-only hook invoked after safety backup finishes and before restore DB transaction opens (for watermark testing). */
  onAfterSafetyBackupBeforeRestoreTx?: (context: { restoreId: string; companyId: string }) => Promise<void> | void;
}

export interface FreshInstallRestoreParams {
  archivePath: string;
  passphrase: string;
  /** Must be explicitly `true` to confirm fresh-installation recovery */
  confirmFreshInstallRecovery: boolean;
  actorMeta?: {
    ipAddress?: string | null;
    userAgent?: string | null;
    correlationId?: string | null;
  };
  limits?: Partial<BackupArchiveLimits>;
  storageConfig?: BackupStorageRootConfig;
  prismaClient?: PrismaClient;
  /** Test-only fault-injection hooks (strictly rejected when NODE_ENV !== 'test'). */
  testHooks?: RestoreTestHooks;
}

export interface ExistingCompanyRestoreParams {
  targetCompanyId: string;
  archivePath: string;
  passphrase: string;
  /** Passphrase used to encrypt the mandatory pre-restore safety backup (defaults to `passphrase`) */
  safetyBackupPassphrase?: string;
  /** Must be explicitly `true` to confirm destructive replacement of target company data */
  confirmReplaceExisting: boolean;
  /** Must match the live target company's `Company.code` */
  confirmCompanyCode: string;
  actor: RestoreActorContext;
  limits?: Partial<BackupArchiveLimits>;
  kdfParamsOverride?: Partial<BackupScryptParams>;
  storageConfig?: BackupStorageRootConfig;
  prismaClient?: PrismaClient;
  /** Test-only fault-injection hooks (strictly rejected when NODE_ENV !== 'test'). */
  testHooks?: RestoreTestHooks;
}

export interface RestoreExecutionResult {
  restoreId: string;
  mode: 'FRESH_INSTALL' | 'EXISTING_COMPANY';
  companyId: string;
  companyCode: string;
  companyName: string;
  sourceBackupId: string;
  sourceArchiveSha256: string;
  safetyBackupId: string | null;
  safetyBackupArchivePath: string | null;
  restoredModelCount: number;
  restoredRowCount: number;
  tableCounts: Record<string, number>;
  filesRestored: StagedFileRestoreSummary;
  invalidatedUserSessions: number;
  accountingVerification: RestoreAccountingVerificationReport;
  completedAt: string;
}

const JSON_FIELDS_BY_MODEL = new Map<string, Set<string>>();

function getJsonFieldSet(modelName: string): Set<string> {
  const cached = JSON_FIELDS_BY_MODEL.get(modelName);
  if (cached) {
    return cached;
  }
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === modelName);
  const set = new Set<string>();
  if (model) {
    for (const field of model.fields) {
      if (field.kind === 'scalar' && field.type === 'Json') {
        set.add(field.name);
      }
    }
  }
  JSON_FIELDS_BY_MODEL.set(modelName, set);
  return set;
}

function normalizeRowForPrismaWrite(
  modelName: string,
  row: Record<string, unknown>
): Record<string, unknown> {
  const jsonFields = getJsonFieldSet(modelName);
  if (jsonFields.size === 0) {
    return { ...row };
  }
  const normalized: Record<string, unknown> = { ...row };
  for (const fieldName of jsonFields) {
    if (normalized[fieldName] === null) {
      normalized[fieldName] = Prisma.DbNull;
    }
  }
  return normalized;
}

/**
 * Re-exported alias for the shared global fresh-install bootstrap advisory lock keys
 * coordinated with `SetupService.bootstrapInitialSetup()`.
 */
export function computeFreshInstallAdvisoryLockKeys(): [number, number] {
  return computeFreshInstallBootstrapLockKeys();
}

function assertTestHooksAllowed(testHooks: RestoreTestHooks | undefined, restoreId: string): void {
  if (!testHooks) return;
  const hasAnyHook = Object.values(testHooks).some((v) => v !== undefined);
  if (hasAnyHook && process.env.NODE_ENV !== 'test') {
    throw new RestoreServiceError(
      'UNAUTHORIZED_RESTORE',
      'Privileged restore testHooks are prohibited outside test runtime.',
      403,
      { restoreId }
    );
  }
}

async function assertRestoreReadiness(
  companyId: string | null,
  storageConfig: BackupStorageRootConfig | undefined,
  restoreId: string
): Promise<void> {
  try {
    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, storageConfig);
  } catch (err) {
    if (err instanceof RestoreJournalError) {
      throw new RestoreServiceError('UNRESOLVED_RESTORE_JOURNAL', err.message, err.statusCode, {
        restoreId,
        recoveryProcedure: [
          'An unresolved or corrupt crash-recovery restore journal exists in storage.',
          'Run RestoreReconcilerService.reconcilePendingRestores() or restart the server to complete pending file reconciliation before starting a new backup or restore.',
          'Do NOT manually delete staging, rollback, or journal files while recovery is pending.',
        ],
      });
    }
    throw err;
  }
}

async function acquireAdvisoryXactLock(
  tx: Prisma.TransactionClient,
  key1: number,
  key2: number,
  busyMessage: string
): Promise<void> {
  if (typeof tx.$queryRaw !== 'function') {
    throw new RestoreServiceError(
      'RESTORE_LOCK_UNAVAILABLE',
      'Database advisory locking is unavailable; refusing to execute restore without concurrency protection.',
      503
    );
  }
  const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>(
    Prisma.sql`SELECT pg_try_advisory_xact_lock(${key1}::int, ${key2}::int)::boolean AS acquired`
  );
  if (!rows?.[0]?.acquired) {
    throw new RestoreServiceError('RESTORE_IN_PROGRESS', busyMessage, 409);
  }
}

function getDelegate(
  tx: Prisma.TransactionClient,
  descriptor: BackupModelDescriptor
): {
  create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
  createMany: (args: { data: Record<string, unknown>[] }) => Promise<{ count: number }>;
  deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }>;
  findFirst?: (args: {
    where: Record<string, unknown>;
    select?: Record<string, boolean>;
  }) => Promise<{ id: string } | null>;
  updateMany?: (args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) => Promise<{ count: number }>;
} {
  const delegate = (tx as unknown as Record<string, unknown>)[descriptor.delegateName];
  if (!delegate || typeof delegate !== 'object') {
    throw new RestoreServiceError(
      'RESTORE_TRANSACTION_FAILED',
      `Prisma delegate "${descriptor.delegateName}" is unavailable during restore.`,
      500
    );
  }
  return delegate as {
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
    createMany: (args: { data: Record<string, unknown>[] }) => Promise<{ count: number }>;
    deleteMany: (args: { where: Record<string, unknown> }) => Promise<{ count: number }>;
    findFirst?: (args: {
      where: Record<string, unknown>;
      select?: Record<string, boolean>;
    }) => Promise<{ id: string } | null>;
    updateMany?: (args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) => Promise<{ count: number }>;
  };
}

function buildRecoveryProcedure(
  mode: 'FRESH_INSTALL' | 'EXISTING_COMPANY',
  safetyBackupId: string | null,
  options?: { postCommitFilePending?: boolean }
): string[] {
  if (options?.postCommitFilePending) {
    const steps = [
      'PostgreSQL durably committed the restored company database state, but live file promotion did not finish.',
      'All staging files, rollback snapshots, and the durable restore journal have been preserved on disk.',
      'Resolve the filesystem condition (e.g., file lock/permissions) and run RestoreReconcilerService.reconcilePendingRestores() or restart the CoreERP server to roll forward file promotion deterministically.',
    ];
    if (safetyBackupId) {
      steps.push(
        `The verified, pinned pre-restore safety backup (${safetyBackupId}) also remains preserved in backup storage.`
      );
    }
    return steps;
  }

  if (mode === 'FRESH_INSTALL') {
    return [
      'The fresh-installation restore transaction was rolled back completely; no partial company data or files were committed.',
      'Inspect the reported validation or integrity error and verify the backup archive integrity before retrying.',
      'Re-run fresh-installation recovery once the archive and environment (including BANK_ENCRYPTION_KEY) are confirmed.',
    ];
  }

  const steps = [
    'The restore transaction was rolled back automatically and live company files were not overwritten.',
    'Verify the existing company data and files remain intact.',
  ];
  if (safetyBackupId) {
    steps.push(
      `A verified, pinned pre-restore safety backup (${safetyBackupId}) is preserved in the company backup storage directory and BACKUP_HISTORY_V1 if manual recovery is ever needed.`
    );
  }
  steps.push(
    'Resolve the reported failure cause and run validateBackupForRestore() before attempting another restore.'
  );
  return steps;
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Unexpected restore error';
  return sanitizeSensitiveText(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 500);
}

type PostFailureCommitState = 'COMMITTED' | 'NOT_COMMITTED' | 'UNCERTAIN';

/**
 * Verifies whether PostgreSQL actually committed the restore transaction after `$transaction()`
 * rejected with `dbCommitted === false` (e.g., TCP socket reset right after COMMIT).
 * Never deletes staging/journal unless absence of the commit witness is positively proven (MEDIUM-2).
 */
async function verifyPostFailureCommitWitness(params: {
  db: PrismaClient;
  companyId: string;
  restoreId: string;
  err: unknown;
}): Promise<PostFailureCommitState> {
  // Known pre-commit application rejections thrown inside our tx callback before COMMIT
  if (
    params.err instanceof RestoreServiceError ||
    params.err instanceof RestoreValidationError ||
    params.err instanceof RestoreAccountingVerificationError
  ) {
    return 'NOT_COMMITTED';
  }

  const findFirst = params.db?.auditLog?.findFirst;
  if (typeof findFirst !== 'function') {
    return process.env.NODE_ENV === 'test' ? 'NOT_COMMITTED' : 'UNCERTAIN';
  }

  try {
    const witness = await findFirst.call(params.db.auditLog, {
      where: {
        companyId: params.companyId,
        action: 'COMPANY_RESTORE_COMPLETED',
        entity: 'CompanyRestore',
        entityId: params.restoreId,
      },
      select: { id: true },
    });
    return witness ? 'COMMITTED' : 'NOT_COMMITTED';
  } catch {
    return 'UNCERTAIN';
  }
}

function logRestoreFailureTelemetry(params: {
  restoreId: string;
  mode: 'FRESH_INSTALL' | 'EXISTING_COMPANY';
  companyId: string | null;
  errorCode: string;
  safetyBackupId: string | null;
  dbCommitted: boolean;
  err: unknown;
}): void {
  console.error(
    JSON.stringify({
      event: 'COREERP_RESTORE_FAILURE',
      restoreId: params.restoreId,
      mode: params.mode,
      companyId: params.companyId,
      errorCode: params.errorCode,
      safetyBackupId: params.safetyBackupId,
      dbCommitted: params.dbCommitted,
      message: sanitizeErrorMessage(params.err),
      timestamp: new Date().toISOString(),
    })
  );
}

async function verifyLiveSuperAdminUser(
  client: Pick<PrismaClient, 'user'> | Prisma.TransactionClient,
  actorUserId: string,
  targetCompanyId: string,
  restoreId: string
): Promise<void> {
  if (!UUID_REGEX.test(actorUserId)) {
    throw new RestoreServiceError(
      'UNAUTHORIZED_RESTORE',
      'Restore actor userId must be a valid UUID belonging to an active SUPER_ADMIN.',
      403,
      { restoreId }
    );
  }

  const userDelegate = (client as unknown as {
    user?: {
      findUnique?: (args: {
        where: { id: string };
        select: { id: true; companyId: true; role: true; isActive: true };
      }) => Promise<{ id: string; companyId: string; role: Role; isActive: boolean } | null>;
    };
  }).user;

  if (!userDelegate || typeof userDelegate.findUnique !== 'function') {
    throw new RestoreServiceError(
      'UNAUTHORIZED_RESTORE',
      'Unable to verify live SUPER_ADMIN authorization against PostgreSQL.',
      503,
      { restoreId }
    );
  }

  const liveUser = await userDelegate.findUnique({
    where: { id: actorUserId },
    select: { id: true, companyId: true, role: true, isActive: true },
  });

  if (
    !liveUser ||
    liveUser.companyId !== targetCompanyId ||
    liveUser.role !== 'SUPER_ADMIN' ||
    liveUser.isActive !== true
  ) {
    throw new RestoreServiceError(
      'UNAUTHORIZED_RESTORE',
      'Restore denied: live database verification requires an active SUPER_ADMIN user belonging to the target company.',
      403,
      { restoreId }
    );
  }
}

function stripOuterSqlParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let wrapsEntire = true;
    for (let i = 0; i < current.length; i++) {
      if (current[i] === '(') depth++;
      else if (current[i] === ')') depth--;
      if (depth === 0 && i < current.length - 1) {
        wrapsEntire = false;
        break;
      }
    }
    if (!wrapsEntire || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function extractNormalizedWhereConjuncts(indexDef: string): string[] | null {
  const whereMatch = /\bWHERE\b([\s\S]+)$/i.exec(indexDef);
  if (!whereMatch) return null;
  const predicate = stripOuterSqlParens(whereMatch[1]);
  if (!predicate) return null;

  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < predicate.length; i++) {
    const ch = predicate[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0) {
      const slice = predicate.slice(i);
      const andMatch = /^\s+AND\s+/i.exec(slice);
      if (andMatch) {
        parts.push(predicate.slice(start, i));
        i += andMatch[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(predicate.slice(start));

  return parts
    .map((part) =>
      stripOuterSqlParens(part)
        .replace(/\s+/g, ' ')
        .replace(/\s*=\s*/g, '=')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean)
    .sort();
}

function hasExactNormalizedConjuncts(
  indexDef: string,
  expectedSortedConjuncts: readonly string[]
): boolean {
  const actual = extractNormalizedWhereConjuncts(indexDef);
  if (!actual || actual.length !== expectedSortedConjuncts.length) {
    return false;
  }
  return expectedSortedConjuncts.every((expected, idx) => actual[idx] === expected);
}

/**
 * Read-only PostgreSQL catalog check verifying that all SQL-only partial unique indexes
 * exist with their exact uniqueness, key columns, and WHERE predicates before any
 * destructive restore deletion or insertion runs:
 *   1. `UserBranchAccess_companyId_userId_single_primary_key`:
 *      UNIQUE ("companyId", "userId") WHERE ("isPrimary" = true AND "isActive" = true)
 *   2. `UserBranchAccess_companyId_userId_branchId_active_key`:
 *      UNIQUE ("companyId", "userId", "branchId") WHERE ("isActive" = true)
 *   3. `Employee_companyId_previousEmployeeId_not_null_key`:
 *      UNIQUE ("companyId", "previousEmployeeId") WHERE ("previousEmployeeId" IS NOT NULL)
 *   4. All Phase 5E partial unique indexes, `CompanyBankAccount_id_companyId_key`,
 *      all Phase 5E SQL CHECK constraints (`contype = 'c'`, `convalidated = true`),
 *      and all Phase 5E composite tenant foreign keys (`contype = 'f'`, `convalidated = true`).
 * Never executes DDL or auto-repairs the database schema.
 */
export const REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES = [
  { tablename: 'FinalSettlement', indexname: 'FinalSettlement_companyId_employeeId_active_key', isPartial: true },
  { tablename: 'FinalSettlement', indexname: 'FinalSettlement_journalEntryId_unique_not_null', isPartial: true },
  { tablename: 'FinalSettlement', indexname: 'FinalSettlement_reversalJournalEntryId_unique_not_null', isPartial: true },
  { tablename: 'FinalSettlementWriteOff', indexname: 'FinalSettlementWriteOff_journalEntryId_unique_not_null', isPartial: true },
  { tablename: 'FinalSettlementWriteOff', indexname: 'FinalSettlementWriteOff_reversalJournalEntryId_unique_not_null', isPartial: true },
  { tablename: 'EmployeeRecoveryReceipt', indexname: 'EmployeeRecoveryReceipt_journalEntryId_unique_not_null', isPartial: true },
  { tablename: 'EmployeeRecoveryReceipt', indexname: 'EmployeeRecoveryReceipt_reversalJournalEntryId_unique_not_null', isPartial: true },
  { tablename: 'EmployeeAdvanceAllocation', indexname: 'EmployeeAdvanceAllocation_active_header_key', isPartial: true },
  { tablename: 'EmployeeAdvanceAllocation', indexname: 'EmployeeAdvanceAllocation_active_line_key', isPartial: true },
  { tablename: 'FinalSettlementAdvanceRecovery', indexname: 'FinalSettlementAdvanceRecovery_header_unique_key', isPartial: true },
  { tablename: 'FinalSettlementAdvanceRecovery', indexname: 'FinalSettlementAdvanceRecovery_allocation_unique_key', isPartial: true },
  { tablename: 'CompanyBankAccount', indexname: 'CompanyBankAccount_id_companyId_key', isPartial: false },
] as const;

export const REQUIRED_PHASE5E_CHECK_CONSTRAINTS = [
  'FinalSettlement_dates_chk',
  'FinalSettlement_totals_nonneg_chk',
  'FinalSettlement_net_math_chk',
  'FinalSettlement_outcome_consistency_chk',
  'FinalSettlement_settled_paid_bounds_chk',
  'FinalSettlement_recoverable_math_chk',
  'FinalSettlement_four_eyes_post_chk',
  'FinalSettlement_posted_actor_chk',
  'FinalSettlement_posted_journal_chk',
  'FinalSettlement_reversed_journal_chk',
  'FinalSettlement_new_accruals_nonneg_chk',
  'FinalSettlement_three_person_sod_chk',
  'FinalSettlement_reversed_actor_sod_chk',
  'FinalSettlement_settled_balance_chk',
  'FinalSettlementLine_lineNumber_pos_chk',
  'FinalSettlementLine_amount_positive_chk',
  'FinalSettlementAdvanceRecovery_voucher_amount_pos_chk',
  'FinalSettlementAdvanceRecovery_amount_bounds_chk',
  'FinalSettlementWriteOff_amount_positive_chk',
  'FinalSettlementWriteOff_four_eyes_chk',
  'FinalSettlementWriteOff_approved_actor_chk',
  'FinalSettlementWriteOff_approved_journal_chk',
  'FinalSettlementWriteOff_reversed_journal_chk',
  'FinalSettlementWriteOff_reversed_actor_sod_chk',
  'FinalSettlementWriteOff_rejected_actor_chk',
  'FinalSettlementWriteOff_ledgers_distinct_chk',
  'EmployeeRecoveryReceipt_amount_positive_chk',
  'EmployeeRecoveryReceipt_posted_journal_chk',
  'EmployeeRecoveryReceipt_void_journal_chk',
  'EmployeeRecoveryReceipt_void_actor_chk',
  'EmployeeRecoveryReceipt_ledgers_distinct_chk',
  'EmployeeRecoveryReceipt_cash_no_bank_chk',
  'EmployeeRecoveryReceipt_bank_identification_chk',
  'EmployeeAdvanceAllocation_amounts_chk',
  'EmployeeAdvanceAllocation_remaining_math_chk',
  'EmployeeAdvanceAllocation_four_eyes_chk',
  'EmployeeAdvanceAllocation_approved_actor_chk',
  'EmployeeAdvanceAllocation_recovered_state_chk',
  'EmployeeAdvanceAllocation_released_actor_chk',
  'EmployeeAdvanceAllocation_voided_actor_chk',
  'PaymentVoucher_fnf_single_settlement_chk',
  'PaymentVoucher_fnf_post_sod_chk',
  'PaymentVoucher_fnf_reversal_sod_chk',
] as const;

export const REQUIRED_PHASE5E_COMPOSITE_FKS = [
  'FinalSettlement_branchId_companyId_fkey',
  'FinalSettlement_employeeId_companyId_fkey',
  'FinalSettlement_createdByUserId_companyId_fkey',
  'FinalSettlement_calculatedByUserId_companyId_fkey',
  'FinalSettlement_accountsApprovedByUserId_companyId_fkey',
  'FinalSettlement_postedByUserId_companyId_fkey',
  'FinalSettlement_cancelledByUserId_companyId_fkey',
  'FinalSettlement_reversedByUserId_companyId_fkey',
  'FinalSettlement_fiscalPeriodId_companyId_fkey',
  'FinalSettlement_employeePayableLedgerId_companyId_fkey',
  'FinalSettlement_recoverableLedgerId_companyId_fkey',
  'FinalSettlement_journalEntryId_companyId_fkey',
  'FinalSettlement_reversalJournalEntryId_companyId_fkey',
  'FinalSettlementLine_finalSettlementId_companyId_fkey',
  'FinalSettlementLine_ledgerId_companyId_fkey',
  'FinalSettlementAdvanceRecovery_finalSettlementId_companyId_fkey',
  'FinalSettlementAdvanceRecovery_advanceAllocationId_company_fkey',
  'FinalSettlementAdvanceRecovery_paymentVoucherId_companyId_fkey',
  'FinalSettlementAdvanceRecovery_advanceLedgerId_companyId_fkey',
  'FinalSettlementWriteOff_finalSettlementId_companyId_fkey',
  'FinalSettlementWriteOff_requestedByUserId_companyId_fkey',
  'FinalSettlementWriteOff_approvedByUserId_companyId_fkey',
  'FinalSettlementWriteOff_rejectedByUserId_companyId_fkey',
  'FinalSettlementWriteOff_reversedByUserId_companyId_fkey',
  'FinalSettlementWriteOff_expenseLedgerId_companyId_fkey',
  'FinalSettlementWriteOff_recoverableLedgerId_companyId_fkey',
  'FinalSettlementWriteOff_journalEntryId_companyId_fkey',
  'FinalSettlementWriteOff_reversalJournalEntryId_companyId_fkey',
  'EmployeeRecoveryReceipt_branchId_companyId_fkey',
  'EmployeeRecoveryReceipt_employeeId_companyId_fkey',
  'EmployeeRecoveryReceipt_finalSettlementId_companyId_fkey',
  'EmployeeRecoveryReceipt_bankAccountId_companyId_fkey',
  'EmployeeRecoveryReceipt_receivingLedgerId_companyId_fkey',
  'EmployeeRecoveryReceipt_recoverableLedgerId_companyId_fkey',
  'EmployeeRecoveryReceipt_journalEntryId_companyId_fkey',
  'EmployeeRecoveryReceipt_reversalJournalEntryId_companyId_fkey',
  'EmployeeRecoveryReceipt_createdByUserId_companyId_fkey',
  'EmployeeRecoveryReceipt_voidedByUserId_companyId_fkey',
  'PaymentVoucher_finalSettlementId_companyId_fkey',
  'EmployeeAdvanceAllocation_employeeId_companyId_fkey',
  'EmployeeAdvanceAllocation_paymentVoucherId_companyId_fkey',
  'EmployeeAdvanceAllocation_paymentVoucherLineId_companyId_fkey',
  'EmployeeAdvanceAllocation_advanceLedgerId_companyId_fkey',
  'EmployeeAdvanceAllocation_createdByUserId_companyId_fkey',
  'EmployeeAdvanceAllocation_approvedByUserId_companyId_fkey',
  'EmployeeAdvanceAllocation_releasedByUserId_companyId_fkey',
  'EmployeeAdvanceAllocation_voidedByUserId_companyId_fkey',
] as const;

export function buildValidDatabaseParityCatalogMocks(): {
  pgIndexRows: Array<{ indexname: string; indexdef: string }>;
  pgConstraintRows: Array<{ conname: string; contype: string; convalidated: boolean }>;
} {
  const pgIndexRows: Array<{ indexname: string; indexdef: string }> = [
    {
      indexname: 'UserBranchAccess_companyId_userId_single_primary_key',
      indexdef:
        'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_single_primary_key" ON public."UserBranchAccess" USING btree ("companyId", "userId") WHERE (("isPrimary" = true) AND ("isActive" = true))',
    },
    {
      indexname: 'UserBranchAccess_companyId_userId_branchId_active_key',
      indexdef:
        'CREATE UNIQUE INDEX "UserBranchAccess_companyId_userId_branchId_active_key" ON public."UserBranchAccess" USING btree ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
    },
    {
      indexname: 'Employee_companyId_previousEmployeeId_not_null_key',
      indexdef:
        'CREATE UNIQUE INDEX "Employee_companyId_previousEmployeeId_not_null_key" ON public."Employee" USING btree ("companyId", "previousEmployeeId") WHERE ("previousEmployeeId" IS NOT NULL)',
    },
    ...REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES.map((spec) => ({
      indexname: spec.indexname,
      indexdef: spec.isPartial
        ? `CREATE UNIQUE INDEX "${spec.indexname}" ON public."${spec.tablename}" USING btree ("id") WHERE ("id" IS NOT NULL)`
        : `CREATE UNIQUE INDEX "${spec.indexname}" ON public."${spec.tablename}" USING btree ("id", "companyId")`,
    })),
  ];

  const pgConstraintRows: Array<{ conname: string; contype: string; convalidated: boolean }> = [
    ...REQUIRED_PHASE5E_CHECK_CONSTRAINTS.map((conname) => ({
      conname,
      contype: 'c',
      convalidated: true,
    })),
    ...REQUIRED_PHASE5E_COMPOSITE_FKS.map((conname) => ({
      conname,
      contype: 'f',
      convalidated: true,
    })),
  ];

  return { pgIndexRows, pgConstraintRows };
}

export async function verifyDatabaseConstraintParity(
  tx: Prisma.TransactionClient,
  restoreId: string
): Promise<void> {
  const requiredLegacyIndexes = [
    {
      indexName: 'UserBranchAccess_companyId_userId_single_primary_key',
      keyColumnsRegex: /\(\s*"companyId"\s*,\s*"userId"\s*\)/i,
      expectedConjuncts: ['"isactive"=true', '"isprimary"=true'] as const,
      expectedDescription:
        'partial unique index "UserBranchAccess_companyId_userId_single_primary_key" on ("companyId", "userId") WHERE ("isPrimary" = true AND "isActive" = true)',
    },
    {
      indexName: 'UserBranchAccess_companyId_userId_branchId_active_key',
      keyColumnsRegex: /\(\s*"companyId"\s*,\s*"userId"\s*,\s*"branchId"\s*\)/i,
      expectedConjuncts: ['"isactive"=true'] as const,
      expectedDescription:
        'partial unique index "UserBranchAccess_companyId_userId_branchId_active_key" on ("companyId", "userId", "branchId") WHERE ("isActive" = true)',
    },
    {
      indexName: 'Employee_companyId_previousEmployeeId_not_null_key',
      keyColumnsRegex: /\(\s*"companyId"\s*,\s*"previousEmployeeId"\s*\)/i,
      expectedConjuncts: ['"previousemployeeid" is not null'] as const,
      expectedDescription:
        'partial unique index "Employee_companyId_previousEmployeeId_not_null_key" on ("companyId", "previousEmployeeId") WHERE ("previousEmployeeId" IS NOT NULL)',
    },
  ] as const;

  if (typeof tx.$queryRaw !== 'function') {
    throw new RestoreServiceError(
      'RESTORE_CONSTRAINT_PARITY_FAILED',
      'PostgreSQL schema parity check failed: raw SQL catalog query is unavailable to verify required partial unique indexes, CHECK constraints, and composite foreign keys.',
      503,
      {
        restoreId,
        details: {
          indexNames: [
            ...requiredLegacyIndexes.map((r) => r.indexName),
            ...REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES.map((r) => r.indexname),
          ],
        },
      }
    );
  }

  const indexRows = await tx.$queryRaw<Array<{ indexname?: string; indexdef?: string }>>(
    Prisma.sql`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('UserBranchAccess', 'Employee', 'FinalSettlement', 'FinalSettlementWriteOff', 'EmployeeRecoveryReceipt', 'EmployeeAdvanceAllocation', 'FinalSettlementAdvanceRecovery', 'CompanyBankAccount')`
  );

  const indexByName = new Map<string, string>();
  if (Array.isArray(indexRows)) {
    for (const row of indexRows) {
      if (typeof row?.indexname === 'string' && typeof row?.indexdef === 'string') {
        indexByName.set(row.indexname, row.indexdef);
      }
    }
  }

  for (const spec of requiredLegacyIndexes) {
    const indexDef = indexByName.get(spec.indexName) ?? '';
    const isUniqueIndex = /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(indexDef);
    const hasKeyColumns = spec.keyColumnsRegex.test(indexDef);
    const hasExpectedPredicate = hasExactNormalizedConjuncts(indexDef, spec.expectedConjuncts);

    if (!indexDef || !isUniqueIndex || !hasKeyColumns || !hasExpectedPredicate) {
      throw new RestoreServiceError(
        'RESTORE_CONSTRAINT_PARITY_FAILED',
        `PostgreSQL schema parity check failed: ${spec.expectedDescription} is missing or invalid.`,
        409,
        {
          restoreId,
          details: {
            indexName: spec.indexName,
            observedIndexDef: indexDef || null,
          },
        }
      );
    }
  }

  for (const spec of REQUIRED_PHASE5E_PARTIAL_UNIQUE_INDEXES) {
    const indexDef = indexByName.get(spec.indexname) ?? '';
    const isUniqueIndex = /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(indexDef);
    const hasPredicateIfRequired = !spec.isPartial || /\bWHERE\b/i.test(indexDef);
    if (!indexDef || !isUniqueIndex || !hasPredicateIfRequired) {
      throw new RestoreServiceError(
        'RESTORE_CONSTRAINT_PARITY_FAILED',
        `PostgreSQL schema parity check failed: required Phase 5E ${spec.isPartial ? 'partial ' : ''}unique index "${spec.indexname}" on "${spec.tablename}" is missing or invalid.`,
        409,
        {
          restoreId,
          details: {
            indexName: spec.indexname,
            tableName: spec.tablename,
            observedIndexDef: indexDef || null,
          },
        }
      );
    }
  }

  const constraintRows = await tx.$queryRaw<
    Array<{ conname?: string; contype?: string; convalidated?: boolean }>
  >(
    Prisma.sql`SELECT c.conname, c.contype::text AS contype, c.convalidated FROM pg_constraint c INNER JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = current_schema() AND c.contype IN ('c', 'f')`
  );

  const constraintByName = new Map<string, { contype: string; convalidated: boolean }>();
  if (Array.isArray(constraintRows)) {
    for (const row of constraintRows) {
      if (typeof row?.conname === 'string' && typeof row?.contype === 'string') {
        constraintByName.set(row.conname, {
          contype: row.contype,
          convalidated: Boolean(row.convalidated),
        });
      }
    }
  }

  const missingOrInvalidChecks: string[] = [];
  for (const checkName of REQUIRED_PHASE5E_CHECK_CONSTRAINTS) {
    const found = constraintByName.get(checkName);
    if (!found || found.contype !== 'c' || !found.convalidated) {
      missingOrInvalidChecks.push(checkName);
    }
  }
  if (missingOrInvalidChecks.length > 0) {
    throw new RestoreServiceError(
      'RESTORE_CONSTRAINT_PARITY_FAILED',
      `PostgreSQL schema parity check failed: missing or unvalidated Phase 5E CHECK constraint(s): ${missingOrInvalidChecks.slice(0, 5).join(', ')}${missingOrInvalidChecks.length > 5 ? ` (+${missingOrInvalidChecks.length - 5} more)` : ''}.`,
      409,
      {
        restoreId,
        details: { missingOrInvalidChecks },
      }
    );
  }

  const missingOrInvalidFks: string[] = [];
  for (const fkName of REQUIRED_PHASE5E_COMPOSITE_FKS) {
    const found = constraintByName.get(fkName);
    if (!found || found.contype !== 'f' || !found.convalidated) {
      missingOrInvalidFks.push(fkName);
    }
  }
  if (missingOrInvalidFks.length > 0) {
    throw new RestoreServiceError(
      'RESTORE_CONSTRAINT_PARITY_FAILED',
      `PostgreSQL schema parity check failed: missing or unvalidated Phase 5E composite foreign key constraint(s): ${missingOrInvalidFks.slice(0, 5).join(', ')}${missingOrInvalidFks.length > 5 ? ` (+${missingOrInvalidFks.length - 5} more)` : ''}.`,
      409,
      {
        restoreId,
        details: { missingOrInvalidFks },
      }
    );
  }
}

/**
 * Deletes all existing rows belonging strictly to `companyId` across all 53 company-scoped models
 * in exact reverse topological FK dependency order.
 *
 * Platform-global `SystemSetting` and all other companies are NEVER touched.
 */
async function deleteCompanyDataInReverseOrder(
  tx: Prisma.TransactionClient,
  companyId: string
): Promise<void> {
  // Purge environment-ephemeral company records (e.g. PushSubscription) strictly for the target
  // company before reverse-deleting company models so ON DELETE RESTRICT on Company is preserved
  // and stale pre-restore device registrations never linger post-restore.
  for (const ephemeral of EXCLUDED_EPHEMERAL_COMPANY_MODELS) {
    const rawDelegate = (tx as unknown as Record<string, unknown>)[ephemeral.delegateName] as
      | { deleteMany?: (args: { where: Record<string, unknown> }) => Promise<{ count: number }> }
      | undefined;
    if (!rawDelegate || typeof rawDelegate.deleteMany !== 'function') {
      throw new RestoreServiceError(
        'RESTORE_TRANSACTION_FAILED',
        `Prisma delegate "${ephemeral.delegateName}" is unavailable during ephemeral restore cleanup.`,
        500
      );
    }
    await rawDelegate.deleteMany({ where: { companyId } });
  }

  const reverseModels = [...BACKUP_COMPANY_MODELS].reverse();

  for (const descriptor of reverseModels) {
    const delegate = getDelegate(tx, descriptor);

    if (descriptor.modelName === 'AccountGroup' && typeof delegate.updateMany === 'function') {
      // Clear self-referential `parentGroupId` (ON DELETE RESTRICT) before bulk deleting AccountGroup
      await delegate.updateMany({
        where: { companyId },
        data: { parentGroupId: null },
      });
    } else if (descriptor.modelName === 'Employee' && typeof delegate.updateMany === 'function') {
      // Clear self-referential `previousEmployeeId` (ON DELETE RESTRICT) and rehire metadata
      // (to satisfy Employee_rehire_metadata_consistency_chk) before bulk deleting Employee
      await delegate.updateMany({
        where: { companyId },
        data: {
          previousEmployeeId: null,
          rehireReason: null,
          rehireApprovedById: null,
          rehireApprovedAt: null,
        },
      });
    }

    if (descriptor.scope === 'company_root') {
      await delegate.deleteMany({ where: { id: companyId } });
    } else if (descriptor.scope === 'parent_relation') {
      if (!descriptor.parentRelationName) {
        throw new RestoreServiceError(
          'RESTORE_TRANSACTION_FAILED',
          `Parent relation missing for model ${descriptor.modelName}.`,
          500
        );
      }
      await delegate.deleteMany({
        where: {
          [descriptor.parentRelationName]: { companyId },
        },
      });
    } else {
      await delegate.deleteMany({ where: { companyId } });
    }
  }
}

/**
 * Inserts all validated rows for all 53 company-scoped models in exact forward topological order.
 * Applies strict session-invalidation `tokenVersion` bumps on `User` rows and preserves host
 * `BACKUP_HISTORY_V1` when provided.
 */
async function insertCompanyDataInForwardOrder(params: {
  tx: Prisma.TransactionClient;
  bundle: ValidatedRestoreBundle;
  existingTokenVersionByUserId: Map<string, number>;
  maxExistingTokenVersion: number;
  preservedBackupHistoryRow: {
    id: string;
    companyId: string;
    key: string;
    value: string;
    createdAt: Date;
    updatedAt: Date;
  } | null;
}): Promise<{
  restoredRowCount: number;
  tableCounts: Record<string, number>;
  invalidatedUserSessions: number;
  restoredUserIds: Set<string>;
}> {
  const {
    tx,
    bundle,
    existingTokenVersionByUserId,
    maxExistingTokenVersion,
    preservedBackupHistoryRow,
  } = params;

  let restoredRowCount = 0;
  let invalidatedUserSessions = 0;
  const tableCounts: Record<string, number> = {};
  const restoredUserIds = new Set<string>();

  for (const descriptor of BACKUP_COMPANY_MODELS) {
    const rawRows = bundle.hydratedRowsByModel.get(descriptor.modelName) ?? [];
    const delegate = getDelegate(tx, descriptor);

    let preparedRows: Record<string, unknown>[];

    if (descriptor.modelName === 'User') {
      preparedRows = rawRows.map((row) => {
        const userId = String(row.id);
        restoredUserIds.add(userId);
        const restoredVersion =
          typeof row.tokenVersion === 'number' && Number.isInteger(row.tokenVersion)
            ? row.tokenVersion
            : 1;
        const priorUserVersion = existingTokenVersionByUserId.get(userId) ?? 0;
        const nextTokenVersion =
          Math.max(1, restoredVersion, priorUserVersion, maxExistingTokenVersion) + 1;
        invalidatedUserSessions += 1;
        return normalizeRowForPrismaWrite('User', {
          ...row,
          tokenVersion: nextTokenVersion,
        });
      });
    } else if (descriptor.modelName === 'CompanySetting') {
      // Defensive guard: ensure archive never re-introduces host-local BACKUP_HISTORY_V1
      preparedRows = rawRows
        .filter((row) => row.key !== BACKUP_HISTORY_SETTING_KEY)
        .map((row) => normalizeRowForPrismaWrite('CompanySetting', row));

      if (preservedBackupHistoryRow) {
        preparedRows.push(
          normalizeRowForPrismaWrite('CompanySetting', {
            id: preservedBackupHistoryRow.id,
            companyId: preservedBackupHistoryRow.companyId,
            key: preservedBackupHistoryRow.key,
            value: preservedBackupHistoryRow.value,
            createdAt: preservedBackupHistoryRow.createdAt,
            updatedAt: preservedBackupHistoryRow.updatedAt,
          })
        );
      }
    } else {
      preparedRows = rawRows.map((row) => normalizeRowForPrismaWrite(descriptor.modelName, row));
    }

    tableCounts[descriptor.modelName] = preparedRows.length;
    restoredRowCount += preparedRows.length;

    if (preparedRows.length === 0) {
      continue;
    }

    // Insert Company and self-referencing models (`AccountGroup`, `Employee`) row-by-row to strictly uphold
    // parent-before-child / previous-before-rehired ordering on self-referential foreign keys.
    if (
      descriptor.modelName === 'Company' ||
      descriptor.modelName === 'AccountGroup' ||
      descriptor.modelName === 'Employee'
    ) {
      for (const row of preparedRows) {
        await delegate.create({ data: row });
      }
      continue;
    }

    for (let offset = 0; offset < preparedRows.length; offset += BULK_INSERT_CHUNK_SIZE) {
      const chunk = preparedRows.slice(offset, offset + BULK_INSERT_CHUNK_SIZE);
      await delegate.createMany({ data: chunk });
    }
  }

  return {
    restoredRowCount,
    tableCounts,
    invalidatedUserSessions,
    restoredUserIds,
  };
}

/**
 * Checks global `@unique` constraints AND cross-company primary-key (`id`) UUID collisions
 * against OTHER companies BEFORE any destructive mutation.
 */
async function checkCrossCompanyGlobalUniqueConflicts(
  tx: Prisma.TransactionClient,
  bundle: ValidatedRestoreBundle,
  targetCompanyId: string
): Promise<void> {
  const companyRow = bundle.hydratedRowsByModel.get('Company')?.[0];
  if (companyRow && typeof companyRow.code === 'string') {
    const conflictingCompany = await tx.company.findFirst({
      where: {
        code: companyRow.code,
        id: { not: targetCompanyId },
      },
      select: { id: true, code: true },
    });
    if (conflictingCompany) {
      throw new RestoreServiceError(
        'GLOBAL_UNIQUE_CONFLICT',
        `Cannot restore company: Company.code "${companyRow.code}" is already used by another company on this instance.`,
        409
      );
    }
  }

  const terminals = bundle.hydratedRowsByModel.get('BiometricTerminal') ?? [];
  const apiKeyHashes = terminals
    .map((t) => (typeof t.apiKeyHash === 'string' ? t.apiKeyHash : null))
    .filter((v): v is string => Boolean(v));
  if (apiKeyHashes.length > 0) {
    const conflictingTerminal = await tx.biometricTerminal.findFirst({
      where: {
        apiKeyHash: { in: apiKeyHashes },
        companyId: { not: targetCompanyId },
      },
      select: { id: true },
    });
    if (conflictingTerminal) {
      throw new RestoreServiceError(
        'GLOBAL_UNIQUE_CONFLICT',
        'Cannot restore company: a BiometricTerminal API key hash conflicts with another company on this instance.',
        409
      );
    }
  }

  const employees = bundle.hydratedRowsByModel.get('Employee') ?? [];
  const employeeUserIds = employees
    .map((e) => (typeof e.userId === 'string' ? e.userId : null))
    .filter((v): v is string => Boolean(v));
  if (employeeUserIds.length > 0) {
    const conflictingEmpUser = await tx.employee.findFirst({
      where: {
        userId: { in: employeeUserIds },
        companyId: { not: targetCompanyId },
      },
      select: { id: true },
    });
    if (conflictingEmpUser) {
      throw new RestoreServiceError(
        'GLOBAL_UNIQUE_CONFLICT',
        'Cannot restore company: an Employee.userId conflicts with another company on this instance.',
        409
      );
    }
  }

  const employeeLedgerIds = employees
    .map((e) => (typeof e.ledgerId === 'string' ? e.ledgerId : null))
    .filter((v): v is string => Boolean(v));
  if (employeeLedgerIds.length > 0) {
    const conflictingEmpLedger = await tx.employee.findFirst({
      where: {
        ledgerId: { in: employeeLedgerIds },
        companyId: { not: targetCompanyId },
      },
      select: { id: true },
    });
    if (conflictingEmpLedger) {
      throw new RestoreServiceError(
        'GLOBAL_UNIQUE_CONFLICT',
        'Cannot restore company: an Employee.ledgerId conflicts with another company on this instance.',
        409
      );
    }
  }

  // MEDIUM-4: Pre-check primary-key UUID collisions against OTHER companies across all models
  for (const descriptor of BACKUP_COMPANY_MODELS) {
    if (descriptor.scope === 'company_root') continue;
    const rows = bundle.hydratedRowsByModel.get(descriptor.modelName) ?? [];
    if (rows.length === 0) continue;

    const delegate = getDelegate(tx, descriptor);
    if (typeof delegate.findFirst !== 'function') {
      continue;
    }

    const ids = rows
      .map((r) => (typeof r.id === 'string' ? r.id : null))
      .filter((v): v is string => Boolean(v));

    for (let offset = 0; offset < ids.length; offset += BULK_INSERT_CHUNK_SIZE) {
      const idChunk = ids.slice(offset, offset + BULK_INSERT_CHUNK_SIZE);
      const whereClause: Record<string, unknown> =
        descriptor.scope === 'parent_relation' && descriptor.parentRelationName
          ? {
              id: { in: idChunk },
              [descriptor.parentRelationName]: { companyId: { not: targetCompanyId } },
            }
          : {
              id: { in: idChunk },
              companyId: { not: targetCompanyId },
            };

      const conflict = await delegate.findFirst({
        where: whereClause,
        select: { id: true },
      });
      if (conflict) {
        throw new RestoreServiceError(
          'GLOBAL_UNIQUE_CONFLICT',
          `Cannot restore company: ${descriptor.modelName} primary key "${conflict.id}" already belongs to another company on this instance.`,
          409
        );
      }
    }
  }
}

async function promoteAfterCommitWithJournal(params: {
  stagedFiles: StagedCompanyFileRestore;
  journal: RestoreJournalRecord;
  storageConfig?: BackupStorageRootConfig;
  testHooks?: RestoreTestHooks;
}): Promise<void> {
  let activeJournal = params.journal;

  if (params.testHooks?.onAfterDbCommitBeforeFilePromote) {
    await params.testHooks.onAfterDbCommitBeforeFilePromote({
      restoreId: activeJournal.restoreId,
      companyId: activeJournal.companyId,
    });
  }

  activeJournal = await RestoreJournalService.transitionJournal(
    activeJournal,
    { state: 'PROMOTING', lastError: null },
    params.storageConfig
  );

  try {
    await params.stagedFiles.promoteStagedFiles({
      commitAlreadyPersisted: true,
      onAreaStatusChange: async (area, status) => {
        activeJournal = await RestoreJournalService.transitionJournal(
          activeJournal,
          {
            state: 'PROMOTING',
            areaStatus: {
              ...activeJournal.areaStatus,
              [area]: status,
            },
            lastError: null,
          },
          params.storageConfig
        );
      },
      onBeforePromoteArea: params.testHooks?.onBeforeFilePromote,
      onAfterPromoteArea: params.testHooks?.onAfterFilePromoteArea,
    });
  } catch (err) {
    await RestoreJournalService.transitionJournal(
      activeJournal,
      {
        state: 'PROMOTION_PENDING_RECOVERY',
        lastError: sanitizeErrorMessage(err),
      },
      params.storageConfig
    ).catch((jErr) => {
      console.error(
        `[RestoreService] Failed to mark journal ${activeJournal.restoreId} PROMOTION_PENDING_RECOVERY:`,
        sanitizeErrorMessage(jErr)
      );
    });
    throw err;
  }

  activeJournal = await RestoreJournalService.transitionJournal(
    activeJournal,
    { state: 'COMPLETED', lastError: null },
    params.storageConfig
  );

  if (params.testHooks?.onAfterAllFilesPromotedBeforeCleanup) {
    await params.testHooks.onAfterAllFilesPromotedBeforeCleanup({
      restoreId: activeJournal.restoreId,
      companyId: activeJournal.companyId,
    });
  }

  await params.stagedFiles.cleanup();
  await RestoreJournalService.deleteJournal(activeJournal.restoreId, params.storageConfig);
}

export class RestoreService {
  /**
   * Pure read-only pre-restore validation with explicit authorization mode enforcement:
   * - `EXISTING_COMPANY`: requires authenticated SUPER_ADMIN actor matching `expectedCompanyId`
   *   plus live active SUPER_ADMIN verification against PostgreSQL.
   * - `FRESH_INSTALL`: permitted ONLY when the target PostgreSQL database has zero companies
   *   and zero SuperAdmin users.
   */
  static async validateBackupForRestore(
    params: ValidateRestoreParams
  ): Promise<RestoreValidationSummary> {
    if (!params || typeof params !== 'object') {
      throw new RestoreServiceError(
        'UNAUTHORIZED_RESTORE',
        'Restore validation requires explicit authorization mode.',
        403
      );
    }

    const db = params.prismaClient ?? defaultPrisma;

    if (params.mode === 'EXISTING_COMPANY') {
      const safeCompanyId = BackupStorageService.assertValidUuid(
        params.expectedCompanyId,
        'expectedCompanyId'
      );
      if (
        !params.actor ||
        params.actor.role !== 'SUPER_ADMIN' ||
        params.actor.companyId !== safeCompanyId
      ) {
        throw new RestoreServiceError(
          'UNAUTHORIZED_RESTORE',
          'Only an active SUPER_ADMIN belonging to the target company may validate a restore archive.',
          403
        );
      }
      await verifyLiveSuperAdminUser(db, params.actor.userId, safeCompanyId, 'validate-restore');

      return await RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: params.archivePath,
        passphrase: params.passphrase,
        expectedCompanyId: safeCompanyId,
        requireActiveSuperAdmin: params.requireActiveSuperAdmin ?? true,
        limits: params.limits,
      });
    }

    if (params.mode === 'FRESH_INSTALL') {
      const companyDelegate = (db as unknown as {
        company?: { count?: () => Promise<number> };
      })?.company;
      const userDelegate = (db as unknown as {
        user?: { count?: (args: { where: { role: Role } }) => Promise<number> };
      })?.user;

      if (
        !companyDelegate ||
        typeof companyDelegate.count !== 'function' ||
        !userDelegate ||
        typeof userDelegate.count !== 'function'
      ) {
        throw new RestoreServiceError(
          'UNAUTHORIZED_RESTORE',
          'Unable to verify fresh-installation eligibility against PostgreSQL.',
          503
        );
      }

      const [companyCount, superAdminCount] = await Promise.all([
        companyDelegate.count(),
        userDelegate.count({ where: { role: 'SUPER_ADMIN' } }),
      ]);
      if (companyCount > 0 || superAdminCount > 0) {
        throw new RestoreServiceError(
          'FRESH_INSTALL_NOT_ELIGIBLE',
          'Fresh-installation restore validation is only permitted on an empty ERP database with no companies or SuperAdmin users.',
          409
        );
      }

      return await RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: params.archivePath,
        passphrase: params.passphrase,
        expectedCompanyId: params.expectedCompanyId,
        requireActiveSuperAdmin: params.requireActiveSuperAdmin ?? true,
        limits: params.limits,
      });
    }

    throw new RestoreServiceError(
      'UNAUTHORIZED_RESTORE',
      'Invalid or missing authorization mode for restore validation.',
      403
    );
  }

  /**
   * Fresh Installation Recovery (Crash-Safe Commit-First + Coordinated Bootstrap Lock).
   *
   * Permitted ONLY when the instance is completely uninitialized (`companyCount === 0` AND
   * `superAdminCount === 0`), coordinated with `SetupService.bootstrapInitialSetup()` via the
   * shared in-process and PostgreSQL advisory lock namespace.
   */
  static async restoreFreshInstallation(
    params: FreshInstallRestoreParams
  ): Promise<RestoreExecutionResult> {
    const db = params.prismaClient ?? defaultPrisma;
    const restoreId = crypto.randomUUID();

    assertTestHooksAllowed(params.testHooks, restoreId);

    if (params.confirmFreshInstallRecovery !== true) {
      throw new RestoreServiceError(
        'CONFIRMATION_REQUIRED',
        'Fresh-installation recovery requires explicit confirmation (confirmFreshInstallRecovery: true).',
        400,
        { restoreId }
      );
    }

    await assertRestoreReadiness(null, params.storageConfig, restoreId);

    try {
      return await withFreshInstallBootstrapLock(async () => {
        // Fast pre-flight gate before expensive KDF / archive parsing
        const [preCompanyCount, preSuperAdminCount] = await Promise.all([
          db.company.count(),
          db.user.count({ where: { role: 'SUPER_ADMIN' } }),
        ]);
        if (preCompanyCount > 0 || preSuperAdminCount > 0) {
          throw new RestoreServiceError(
            'FRESH_INSTALL_NOT_ELIGIBLE',
            'Fresh-installation recovery is only permitted on an empty ERP installation with no existing companies or SuperAdmin users.',
            409,
            { restoreId }
          );
        }

        // Step 1: Full pre-restore validation & parsing (must contain an active SUPER_ADMIN)
        const bundle = await RestoreValidatorService.validateAndParseArchive({
          archivePath: params.archivePath,
          passphrase: params.passphrase,
          requireActiveSuperAdmin: true,
          limits: params.limits,
        });

        let stagedFiles: StagedCompanyFileRestore | null = null;
        let journal: RestoreJournalRecord | null = null;
        let dbCommitted = false;
        let commitOutcomeUncertain = false;

        try {
          // Step 2: Durably stage company receipts & branding files into same-FS .restore-tmp/
          stagedFiles = await StagedCompanyFileRestore.stageFiles({
            companyId: bundle.companyId,
            restoreId,
            files: bundle.files,
            storageConfig: params.storageConfig,
          });

          // Release file byte buffers from heap now that staged files are durably synced on disk
          for (const f of bundle.files) {
            f.content.fill(0);
          }
          bundle.files.length = 0;

          // Step 3: Write durable PREPARED crash-recovery journal BEFORE opening PostgreSQL tx
          const jPaths = stagedFiles.getJournalPaths();
          journal = await RestoreJournalService.createPreparedJournal({
            restoreId,
            companyId: bundle.companyId,
            mode: 'FRESH_INSTALL',
            sourceBackupId: bundle.manifest.backupId,
            sourceArchiveSha256: bundle.archiveSha256,
            safetyBackupId: null,
            stagedDirs: jPaths.stagedDirs,
            rollbackDirs: jPaths.rollbackDirs,
            liveDirs: jPaths.liveDirs,
            expectedFiles: jPaths.expectedFiles,
            storageConfig: params.storageConfig,
          });

          if (params.testHooks?.onAfterJournalPreparedBeforeCommit) {
            await params.testHooks.onAfterJournalPreparedBeforeCommit({
              restoreId,
              companyId: bundle.companyId,
            });
          }

          let insertedStats:
            | {
                restoredRowCount: number;
                tableCounts: Record<string, number>;
                invalidatedUserSessions: number;
                restoredUserIds: Set<string>;
              }
            | undefined;
          let accountingReport: RestoreAccountingVerificationReport | undefined;

          // Step 4: Single atomic PostgreSQL transaction (COMMITS BEFORE live file promotion)
          await db.$transaction(
            async (tx) => {
              try {
                await acquireFreshInstallBootstrapAdvisoryLock(tx, {
                  requireRawQuery: true,
                  busyMessage:
                    'Another initial setup or fresh-installation recovery operation is already in progress.',
                });
              } catch (lockErr) {
                const code = (lockErr as { code?: string })?.code;
                if (code === 'RESTORE_LOCK_UNAVAILABLE') {
                  throw new RestoreServiceError(
                    'RESTORE_LOCK_UNAVAILABLE',
                    sanitizeErrorMessage(lockErr),
                    503,
                    { restoreId }
                  );
                }
                throw new RestoreServiceError(
                  'RESTORE_IN_PROGRESS',
                  sanitizeErrorMessage(lockErr),
                  409,
                  { restoreId }
                );
              }

              // Authoritative re-check inside locked transaction to prevent TOCTOU races
              const [companyCount, superAdminCount] = await Promise.all([
                tx.company.count(),
                tx.user.count({ where: { role: 'SUPER_ADMIN' } }),
              ]);
              if (companyCount > 0 || superAdminCount > 0) {
                throw new RestoreServiceError(
                  'FRESH_INSTALL_NOT_ELIGIBLE',
                  'Fresh-installation recovery aborted: the ERP instance is already initialized.',
                  409,
                  { restoreId }
                );
              }

              await verifyDatabaseConstraintParity(tx, restoreId);

              insertedStats = await insertCompanyDataInForwardOrder({
                tx,
                bundle,
                existingTokenVersionByUserId: new Map(),
                maxExistingTokenVersion: 0,
                preservedBackupHistoryRow: null,
              });

              if (params.testHooks?.onBeforeAccountingVerify) {
                await params.testHooks.onBeforeAccountingVerify(tx);
              }

              // Read-only post-restore accounting verification BEFORE commit
              accountingReport = await RestoreAccountingVerifier.verifyCompanyInTransaction(
                tx,
                bundle.companyId
              );

              // Durable commit witness inside the PostgreSQL restore transaction
              await tx.auditLog.create({
                data: {
                  companyId: bundle.companyId,
                  userId: null,
                  action: 'COMPANY_RESTORE_COMPLETED',
                  entity: 'CompanyRestore',
                  entityId: restoreId,
                  severity: 'INFO',
                  correlationId: params.actorMeta?.correlationId ?? null,
                  ipAddress: params.actorMeta?.ipAddress ?? null,
                  userAgent: params.actorMeta?.userAgent ?? null,
                  details: JSON.stringify({
                    mode: 'FRESH_INSTALL',
                    restoreId,
                    sourceBackupId: bundle.manifest.backupId,
                    sourceArchiveSha256: bundle.archiveSha256,
                    restoredModelCount: BACKUP_COMPANY_MODELS.length,
                    restoredRowCount: insertedStats.restoredRowCount,
                    restoredFileCount: stagedFiles!.getSummary().totalFiles,
                    invalidatedUserSessions: insertedStats.invalidatedUserSessions,
                    trialBalanceTotalDebit: accountingReport.trialBalanceTotalDebit,
                    trialBalanceTotalCredit: accountingReport.trialBalanceTotalCredit,
                  }),
                },
              });
            },
            {
              maxWait: RESTORE_TX_MAX_WAIT_MS,
              timeout: RESTORE_TX_TIMEOUT_MS,
            }
          );

          dbCommitted = true;

          // Step 5: Post-commit roll-forward file promotion + journal completion + cleanup
          await promoteAfterCommitWithJournal({
            stagedFiles,
            journal,
            storageConfig: params.storageConfig,
            testHooks: params.testHooks,
          });

          return {
            restoreId,
            mode: 'FRESH_INSTALL',
            companyId: bundle.companyId,
            companyCode: bundle.companyCode,
            companyName: bundle.companyName,
            sourceBackupId: bundle.manifest.backupId,
            sourceArchiveSha256: bundle.archiveSha256,
            safetyBackupId: null,
            safetyBackupArchivePath: null,
            restoredModelCount: BACKUP_COMPANY_MODELS.length,
            restoredRowCount: insertedStats!.restoredRowCount,
            tableCounts: insertedStats!.tableCounts,
            filesRestored: stagedFiles.getSummary(),
            invalidatedUserSessions: insertedStats!.invalidatedUserSessions,
            accountingVerification: accountingReport!,
            completedAt: new Date().toISOString(),
          };
        } catch (err) {
          if (!dbCommitted) {
            if (journal) {
              const witnessState = await verifyPostFailureCommitWitness({
                db,
                companyId: bundle.companyId,
                restoreId,
                err,
              });

              if (witnessState === 'COMMITTED') {
                // PostgreSQL committed before transport/socket drop -> preserve staging & journal for roll-forward!
                dbCommitted = true;
                journal = await RestoreJournalService.transitionJournal(
                  journal,
                  {
                    state: 'PROMOTION_PENDING_RECOVERY',
                    lastError: sanitizeErrorMessage(err),
                  },
                  params.storageConfig
                ).catch(() => journal);
              } else if (witnessState === 'UNCERTAIN') {
                // PostgreSQL unreachable or witness lookup failed -> preserve ALL recovery artifacts fail-closed!
                commitOutcomeUncertain = true;
                journal = await RestoreJournalService.transitionJournal(
                  journal,
                  {
                    state: 'PROMOTION_PENDING_RECOVERY',
                    lastError: `Uncertain commit outcome after transaction failure: ${sanitizeErrorMessage(err)}`,
                  },
                  params.storageConfig
                ).catch(() => journal);
              } else {
                // Positively proven no commit witness exists -> safe to clean staging and uncommitted journal.
                if (stagedFiles) {
                  await stagedFiles.cleanup({ force: true });
                }
                await RestoreJournalService.deleteJournal(restoreId, params.storageConfig).catch(
                  (jErr) => {
                    console.error(
                      `[RestoreService] Failed to delete uncommitted journal ${restoreId}:`,
                      sanitizeErrorMessage(jErr)
                    );
                  }
                );
              }
            } else if (stagedFiles) {
              // Journal was never created -> DB transaction never started.
              await stagedFiles.cleanup({ force: true });
            }
          }

          const errorCode: RestoreErrorCode = dbCommitted
            ? 'FILE_PROMOTION_PENDING_RECOVERY'
            : commitOutcomeUncertain
              ? 'RESTORE_COMMIT_OUTCOME_UNCERTAIN'
              : err instanceof RestoreServiceError
                ? err.code
                : err instanceof RestoreAccountingVerificationError
                  ? 'ACCOUNTING_INTEGRITY_VIOLATION'
                  : err instanceof RestoreFileError
                    ? 'FILE_RESTORE_FAILED'
                    : 'RESTORE_TRANSACTION_FAILED';

          logRestoreFailureTelemetry({
            restoreId,
            mode: 'FRESH_INSTALL',
            companyId: bundle.companyId,
            errorCode,
            safetyBackupId: null,
            dbCommitted,
            err,
          });

          if (commitOutcomeUncertain) {
            throw new RestoreServiceError(
              'RESTORE_COMMIT_OUTCOME_UNCERTAIN',
              `Fresh-installation restore transaction failed with an uncertain PostgreSQL commit outcome (${sanitizeErrorMessage(err)}). Recovery journal and staged files have been preserved; run RestoreReconcilerService or restart once PostgreSQL is reachable.`,
              500,
              {
                restoreId,
                recoveryProcedure: buildRecoveryProcedure('FRESH_INSTALL', null, {
                  postCommitFilePending: true,
                }),
              }
            );
          }

          if (dbCommitted) {
            throw new RestoreServiceError(
              'FILE_PROMOTION_PENDING_RECOVERY',
              `Fresh-installation database restore committed, but live file promotion is pending recovery: ${sanitizeErrorMessage(err)}`,
              500,
              {
                restoreId,
                recoveryProcedure: buildRecoveryProcedure('FRESH_INSTALL', null, {
                  postCommitFilePending: true,
                }),
              }
            );
          }

          if (err instanceof RestoreServiceError || err instanceof RestoreValidationError) {
            throw err;
          }
          if (err instanceof RestoreAccountingVerificationError) {
            throw new RestoreServiceError(
              'ACCOUNTING_INTEGRITY_VIOLATION',
              err.message,
              422,
              {
                restoreId,
                recoveryProcedure: buildRecoveryProcedure('FRESH_INSTALL', null),
                details: { violations: err.violations },
              }
            );
          }
          if (err instanceof RestoreFileError) {
            throw new RestoreServiceError(
              'FILE_RESTORE_FAILED',
              err.message,
              err.statusCode,
              {
                restoreId,
                recoveryProcedure: buildRecoveryProcedure('FRESH_INSTALL', null),
              }
            );
          }
          throw new RestoreServiceError(
            'RESTORE_TRANSACTION_FAILED',
            `Fresh-installation recovery failed and was rolled back: ${sanitizeErrorMessage(err)}`,
            500,
            {
              restoreId,
              recoveryProcedure: buildRecoveryProcedure('FRESH_INSTALL', null),
            }
          );
        } finally {
          bundle.dispose();
          if (stagedFiles && !dbCommitted && !commitOutcomeUncertain) {
            await stagedFiles.cleanup();
          }
        }
      });
    } catch (outerErr) {
      if ((outerErr as { code?: string })?.code === 'FRESH_INSTALL_IN_PROGRESS') {
        throw new RestoreServiceError(
          'RESTORE_IN_PROGRESS',
          sanitizeErrorMessage(outerErr),
          409,
          { restoreId }
        );
      }
      throw outerErr;
    }
  }

  /**
   * Existing Company Restore (Crash-Safe Commit-First + Continuous Lock + Watermark Guard).
   *
   * Requires:
   * - Live active `SUPER_ADMIN` in PostgreSQL belonging strictly to `targetCompanyId` (verified both
   *   before safety backup AND inside the locked restore transaction)
   * - Explicit destructive confirmation (`confirmReplaceExisting: true` + matching `confirmCompanyCode`)
   * - Low-memory pre-restore validation BEFORE taking safety backup
   * - ONE continuous exclusive company lock spanning safety backup -> verification -> parse/stage
   *   -> restore transaction -> post-commit file promotion
   * - Deterministic `CompanyStateWatermark` check right before destructive deletion (`409 CONCURRENT_MODIFICATION_DETECTED`)
   * - Durable crash-recovery journal (`PREPARED -> PROMOTING -> COMPLETED` / `PROMOTION_PENDING_RECOVERY`)
   */
  static async restoreExistingCompany(
    params: ExistingCompanyRestoreParams
  ): Promise<RestoreExecutionResult> {
    const db = params.prismaClient ?? defaultPrisma;
    const restoreId = crypto.randomUUID();
    const safeCompanyId = BackupStorageService.assertValidUuid(
      params.targetCompanyId,
      'targetCompanyId'
    );

    assertTestHooksAllowed(params.testHooks, restoreId);

    // 1. Strict RBAC & Tenant Isolation Check (claim check + live DB SUPER_ADMIN verification)
    if (
      !params.actor ||
      params.actor.role !== 'SUPER_ADMIN' ||
      params.actor.companyId !== safeCompanyId
    ) {
      throw new RestoreServiceError(
        'UNAUTHORIZED_RESTORE',
        'Only a SUPER_ADMIN belonging to the target company may restore company data.',
        403,
        { restoreId }
      );
    }

    if (params.confirmReplaceExisting !== true) {
      throw new RestoreServiceError(
        'CONFIRMATION_REQUIRED',
        'Restoring over an existing company requires explicit destructive confirmation (confirmReplaceExisting: true).',
        400,
        { restoreId }
      );
    }

    // Fail closed if startup reconciliation is pending or an unresolved restore journal exists
    await assertRestoreReadiness(safeCompanyId, params.storageConfig, restoreId);

    // Verify live active SUPER_ADMIN in PostgreSQL BEFORE any safety backup or mutation
    await verifyLiveSuperAdminUser(db, params.actor.userId, safeCompanyId, restoreId);

    // 2. Verify live target company exists and confirmation code matches
    const existingCompany = await db.company.findUnique({
      where: { id: safeCompanyId },
      select: { id: true, code: true, name: true },
    });
    if (!existingCompany) {
      throw new RestoreServiceError(
        'COMPANY_NOT_FOUND',
        `Target company ${safeCompanyId} was not found.`,
        404,
        { restoreId }
      );
    }

    const normalizedConfirmCode = String(params.confirmCompanyCode || '').trim();
    if (!normalizedConfirmCode || normalizedConfirmCode !== existingCompany.code) {
      throw new RestoreServiceError(
        'CONFIRMATION_REQUIRED',
        `Company confirmation code does not match target company code "${existingCompany.code}".`,
        400,
        { restoreId }
      );
    }

    // 3. Low-Memory Mandatory Pre-Restore Validation BEFORE acquiring lock or creating safety backup
    //    Immediately disposes decrypted buffers so peak RAM is NOT doubled during safety backup.
    const preValidationSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: params.archivePath,
      passphrase: params.passphrase,
      expectedCompanyId: safeCompanyId,
      requireActiveSuperAdmin: true,
      limits: params.limits,
    });

    if (preValidationSummary.companyId !== safeCompanyId) {
      throw new RestoreServiceError(
        'COMPANY_MISMATCH',
        `Backup archive belongs to company ${preValidationSummary.companyId} and cannot be restored over company ${safeCompanyId}.`,
        403,
        { restoreId }
      );
    }

    let safetyBackupId: string | null = null;
    let safetyBackupArchivePath: string | null = null;
    let bundle: ValidatedRestoreBundle | null = null;
    let stagedFiles: StagedCompanyFileRestore | null = null;
    let journal: RestoreJournalRecord | null = null;
    let dbCommitted = false;
    let commitOutcomeUncertain = false;

    try {
      // 4. Acquire ONE continuous per-company exclusive lock across safety backup -> verify ->
      //    parse/stage -> restore transaction -> post-commit file promotion.
      let result: RestoreExecutionResult;
      try {
        result = await BackupService.withExclusiveCompanyLock(safeCompanyId, async (lockToken) => {
          // 4a. Mandatory Pre-Restore Safety Backup (pinned + verified under the SAME exclusive lock)
          const safetyPassphrase = params.safetyBackupPassphrase ?? params.passphrase;
          let safetyWatermark: CompanyStateWatermark | undefined;
          try {
            const safetyResult = await BackupService.createBackup({
              companyId: safeCompanyId,
              passphrase: safetyPassphrase,
              triggerType: 'PRE_RESTORE_SAFETY',
              pinned: true,
              notes: `Automatic pre-restore safety backup before restore ${restoreId} (source backup ${preValidationSummary.backupId})`,
              actor: {
                companyId: safeCompanyId,
                userId: params.actor.userId,
                role: params.actor.role,
                ipAddress: params.actor.ipAddress,
                userAgent: params.actor.userAgent,
                correlationId: params.actor.correlationId,
              },
              limits: params.limits,
              kdfParamsOverride: params.kdfParamsOverride,
              storageConfig: params.storageConfig,
              prismaClient: db,
              exclusiveLockToken: lockToken,
            });

            await BackupService.verifyBackup({
              companyId: safeCompanyId,
              backupId: safetyResult.backup.backupId,
              passphrase: safetyPassphrase,
              actor: {
                companyId: safeCompanyId,
                userId: params.actor.userId,
                role: params.actor.role,
                ipAddress: params.actor.ipAddress,
                userAgent: params.actor.userAgent,
                correlationId: params.actor.correlationId,
              },
              limits: params.limits,
              storageConfig: params.storageConfig,
              prismaClient: db,
              exclusiveLockToken: lockToken,
            });

            safetyBackupId = safetyResult.backup.backupId;
            safetyBackupArchivePath = safetyResult.archivePath;
            safetyWatermark = safetyResult.companyWatermark;
          } catch (safetyErr) {
            if (safetyErr instanceof BackupServiceError && safetyErr.code === 'BACKUP_IN_PROGRESS') {
              throw new RestoreServiceError(
                'RESTORE_IN_PROGRESS',
                'Another backup or restore operation is already in progress for this company.',
                409,
                { restoreId }
              );
            }
            throw new RestoreServiceError(
              'SAFETY_BACKUP_FAILED',
              `Mandatory pre-restore safety backup failed; restore aborted with zero changes: ${sanitizeErrorMessage(safetyErr)}`,
              500,
              { restoreId }
            );
          }

          if (params.testHooks?.onAfterSafetyBackupBeforeRestoreTx) {
            await params.testHooks.onAfterSafetyBackupBeforeRestoreTx({
              restoreId,
              companyId: safeCompanyId,
            });
          }

          // 4b. Parse validated restore bundle now that safety backup is complete
          bundle = await RestoreValidatorService.validateAndParseArchive({
            archivePath: params.archivePath,
            passphrase: params.passphrase,
            expectedCompanyId: safeCompanyId,
            requireActiveSuperAdmin: true,
            limits: params.limits,
          });
          if (bundle.archiveSha256 !== preValidationSummary.archiveSha256) {
            throw new RestoreValidationError(
              'INVALID_ARCHIVE',
              'Backup archive changed on disk between pre-validation and restore execution.',
              409
            );
          }

          // 4c. Durably stage company receipts & branding into same-FS .restore-tmp/
          stagedFiles = await StagedCompanyFileRestore.stageFiles({
            companyId: safeCompanyId,
            restoreId,
            files: bundle.files,
            storageConfig: params.storageConfig,
          });

          // Release file byte buffers from heap now that staged files are durably synced on disk
          for (const f of bundle.files) {
            f.content.fill(0);
          }
          bundle.files.length = 0;

          // 4d. Write durable PREPARED crash-recovery journal BEFORE opening PostgreSQL tx
          const jPaths = stagedFiles.getJournalPaths();
          journal = await RestoreJournalService.createPreparedJournal({
            restoreId,
            companyId: safeCompanyId,
            mode: 'EXISTING_COMPANY',
            sourceBackupId: bundle.manifest.backupId,
            sourceArchiveSha256: bundle.archiveSha256,
            safetyBackupId,
            stagedDirs: jPaths.stagedDirs,
            rollbackDirs: jPaths.rollbackDirs,
            liveDirs: jPaths.liveDirs,
            expectedFiles: jPaths.expectedFiles,
            storageConfig: params.storageConfig,
          });

          if (params.testHooks?.onAfterJournalPreparedBeforeCommit) {
            await params.testHooks.onAfterJournalPreparedBeforeCommit({
              restoreId,
              companyId: safeCompanyId,
            });
          }

          const [lockKey1, lockKey2] = computeCompanyBackupAdvisoryLockKeys(safeCompanyId);
          let insertedStats:
            | {
                restoredRowCount: number;
                tableCounts: Record<string, number>;
                invalidatedUserSessions: number;
                restoredUserIds: Set<string>;
              }
            | undefined;
          let accountingReport: RestoreAccountingVerificationReport | undefined;

          // 4e. Single atomic PostgreSQL transaction (COMMITS BEFORE live file promotion)
          await db.$transaction(
            async (tx) => {
              await acquireAdvisoryXactLock(
                tx,
                lockKey1,
                lockKey2,
                'Another backup or restore operation holds the company database lock.'
              );

              // Acquire row-level FOR UPDATE lock on target Company BEFORE live watermark computation
              // (MEDIUM-1): serializes concurrent Company updates and child-table FK inserts (FOR KEY SHARE)
              // while respecting top-down FK lock ordering to avoid deadlocks.
              let lockedCompany: { id: string; code: string } | null = null;
              if (typeof tx.$queryRaw === 'function') {
                const lockedRows = await tx.$queryRaw<Array<{ id: string; code: string }>>(
                  Prisma.sql`SELECT id, code FROM "Company" WHERE id = ${safeCompanyId}::uuid FOR UPDATE`
                );
                lockedCompany = lockedRows[0] ?? null;
              } else {
                lockedCompany = await tx.company.findUnique({
                  where: { id: safeCompanyId },
                  select: { id: true, code: true },
                });
              }

              // Re-verify live active SUPER_ADMIN & target company code inside locked tx (HIGH-2)
              await verifyLiveSuperAdminUser(tx, params.actor.userId, safeCompanyId, restoreId);
              if (!lockedCompany) {
                throw new RestoreServiceError(
                  'COMPANY_NOT_FOUND',
                  `Target company ${safeCompanyId} was not found inside restore transaction.`,
                  404,
                  { restoreId, safetyBackupId, safetyBackupArchivePath }
                );
              }
              if (lockedCompany.code !== normalizedConfirmCode) {
                throw new RestoreServiceError(
                  'CONFIRMATION_REQUIRED',
                  `Company code changed to "${lockedCompany.code}" and no longer matches confirmation code.`,
                  400,
                  { restoreId, safetyBackupId, safetyBackupArchivePath }
                );
              }

              // Deterministic CompanyStateWatermark check before destructive deletion (HIGH-3)
              if (safetyWatermark) {
                const liveWatermark = await computeCompanyStateWatermarkInTx(
                  tx,
                  safeCompanyId,
                  params.storageConfig
                );
                if (
                  !liveWatermark ||
                  liveWatermark.companyCode !== safetyWatermark.companyCode ||
                  liveWatermark.totalRows !== safetyWatermark.totalRows ||
                  liveWatermark.modelDigest !== safetyWatermark.modelDigest ||
                  liveWatermark.filesDigest !== safetyWatermark.filesDigest
                ) {
                  throw new RestoreServiceError(
                    'CONCURRENT_MODIFICATION_DETECTED',
                    'Company database records or storage files changed after the pre-restore safety backup snapshot was captured. Restore aborted with zero changes; the verified safety backup has been preserved.',
                    409,
                    {
                      restoreId,
                      safetyBackupId,
                      safetyBackupArchivePath,
                      recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
                    }
                  );
                }
              }

              // Check global @unique & cross-company UUID PK collisions BEFORE deleting anything
              await checkCrossCompanyGlobalUniqueConflicts(tx, bundle!, safeCompanyId);

              // Preserve host BACKUP_HISTORY_V1 (including the just-created safety backup)
              const preservedBackupHistoryRow = await tx.companySetting.findUnique({
                where: {
                  companyId_key: {
                    companyId: safeCompanyId,
                    key: BACKUP_HISTORY_SETTING_KEY,
                  },
                },
                select: {
                  id: true,
                  companyId: true,
                  key: true,
                  value: true,
                  createdAt: true,
                  updatedAt: true,
                },
              });

              // Capture current User tokenVersions so EVERY live session is invalidated
              const currentUsers = await tx.user.findMany({
                where: { companyId: safeCompanyId },
                select: { id: true, tokenVersion: true },
              });
              const existingTokenVersionByUserId = new Map<string, number>();
              let maxExistingTokenVersion = 0;
              for (const u of currentUsers) {
                existingTokenVersionByUserId.set(u.id, u.tokenVersion);
                if (u.tokenVersion > maxExistingTokenVersion) {
                  maxExistingTokenVersion = u.tokenVersion;
                }
              }

              // Verify live PostgreSQL partial unique constraint parity BEFORE destructive delete
              await verifyDatabaseConstraintParity(tx, restoreId);

              // Delete existing company rows in exact reverse FK order
              await deleteCompanyDataInReverseOrder(tx, safeCompanyId);

              // Re-insert restored company rows in exact forward FK order
              insertedStats = await insertCompanyDataInForwardOrder({
                tx,
                bundle: bundle!,
                existingTokenVersionByUserId,
                maxExistingTokenVersion,
                preservedBackupHistoryRow,
              });

              if (params.testHooks?.onBeforeAccountingVerify) {
                await params.testHooks.onBeforeAccountingVerify(tx);
              }

              // Read-only post-restore accounting verification BEFORE commit
              accountingReport = await RestoreAccountingVerifier.verifyCompanyInTransaction(
                tx,
                safeCompanyId
              );

              // Durable commit witness inside the committed transaction
              const auditActorUserId = insertedStats.restoredUserIds.has(params.actor.userId)
                ? params.actor.userId
                : null;
              await tx.auditLog.create({
                data: {
                  companyId: safeCompanyId,
                  userId: auditActorUserId,
                  action: 'COMPANY_RESTORE_COMPLETED',
                  entity: 'CompanyRestore',
                  entityId: restoreId,
                  severity: 'INFO',
                  correlationId: params.actor.correlationId ?? null,
                  ipAddress: params.actor.ipAddress ?? null,
                  userAgent: params.actor.userAgent ?? null,
                  details: JSON.stringify({
                    mode: 'EXISTING_COMPANY',
                    restoreId,
                    actorUserId: params.actor.userId,
                    sourceBackupId: bundle!.manifest.backupId,
                    sourceArchiveSha256: bundle!.archiveSha256,
                    safetyBackupId,
                    restoredModelCount: BACKUP_COMPANY_MODELS.length,
                    restoredRowCount: insertedStats.restoredRowCount,
                    restoredFileCount: stagedFiles!.getSummary().totalFiles,
                    invalidatedUserSessions: insertedStats.invalidatedUserSessions,
                    trialBalanceTotalDebit: accountingReport.trialBalanceTotalDebit,
                    trialBalanceTotalCredit: accountingReport.trialBalanceTotalCredit,
                  }),
                },
              });
            },
            {
              maxWait: RESTORE_TX_MAX_WAIT_MS,
              timeout: RESTORE_TX_TIMEOUT_MS,
            }
          );

          dbCommitted = true;

          // 4f. Post-commit roll-forward file promotion + journal completion + cleanup
          await promoteAfterCommitWithJournal({
            stagedFiles,
            journal,
            storageConfig: params.storageConfig,
            testHooks: params.testHooks,
          });

          return {
            restoreId,
            mode: 'EXISTING_COMPANY',
            companyId: bundle.companyId,
            companyCode: bundle.companyCode,
            companyName: bundle.companyName,
            sourceBackupId: bundle.manifest.backupId,
            sourceArchiveSha256: bundle.archiveSha256,
            safetyBackupId,
            safetyBackupArchivePath,
            restoredModelCount: BACKUP_COMPANY_MODELS.length,
            restoredRowCount: insertedStats!.restoredRowCount,
            tableCounts: insertedStats!.tableCounts,
            filesRestored: stagedFiles.getSummary(),
            invalidatedUserSessions: insertedStats!.invalidatedUserSessions,
            accountingVerification: accountingReport!,
            completedAt: new Date().toISOString(),
          };
        });
      } catch (lockOrTxErr) {
        if (lockOrTxErr instanceof BackupServiceError && lockOrTxErr.code === 'BACKUP_IN_PROGRESS') {
          throw new RestoreServiceError(
            'RESTORE_IN_PROGRESS',
            'Another backup or restore operation is already in progress for this company.',
            409,
            {
              restoreId,
              safetyBackupId,
              safetyBackupArchivePath,
              recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
            }
          );
        }
        throw lockOrTxErr;
      }

      return result;
    } catch (err) {
      if (!dbCommitted) {
        if (journal) {
          const witnessState = await verifyPostFailureCommitWitness({
            db,
            companyId: safeCompanyId,
            restoreId,
            err,
          });

          if (witnessState === 'COMMITTED') {
            // PostgreSQL committed before transport/socket drop -> preserve staging & journal for roll-forward!
            dbCommitted = true;
            journal = await RestoreJournalService.transitionJournal(
              journal,
              {
                state: 'PROMOTION_PENDING_RECOVERY',
                lastError: sanitizeErrorMessage(err),
              },
              params.storageConfig
            ).catch(() => journal);
          } else if (witnessState === 'UNCERTAIN') {
            // PostgreSQL unreachable or witness lookup failed -> preserve ALL recovery artifacts fail-closed!
            commitOutcomeUncertain = true;
            journal = await RestoreJournalService.transitionJournal(
              journal,
              {
                state: 'PROMOTION_PENDING_RECOVERY',
                lastError: `Uncertain commit outcome after transaction failure: ${sanitizeErrorMessage(err)}`,
              },
              params.storageConfig
            ).catch(() => journal);
          } else {
            // Positively proven no commit witness exists -> safe to clean staging and uncommitted journal.
            if (stagedFiles) {
              await stagedFiles.cleanup({ force: true });
            }
            await RestoreJournalService.deleteJournal(restoreId, params.storageConfig).catch(
              (jErr) => {
                console.error(
                  `[RestoreService] Failed to delete uncommitted journal ${restoreId}:`,
                  sanitizeErrorMessage(jErr)
                );
              }
            );
          }
        } else if (stagedFiles) {
          // Journal was never created -> DB transaction never started.
          await stagedFiles.cleanup({ force: true });
        }
      }

      const errorCode = dbCommitted
        ? 'FILE_PROMOTION_PENDING_RECOVERY'
        : commitOutcomeUncertain
          ? 'RESTORE_COMMIT_OUTCOME_UNCERTAIN'
          : err instanceof RestoreServiceError || err instanceof RestoreValidationError
            ? err.code
            : err instanceof RestoreAccountingVerificationError
              ? err.code
              : err instanceof RestoreFileError
                ? 'FILE_RESTORE_FAILED'
                : 'RESTORE_TRANSACTION_FAILED';

      logRestoreFailureTelemetry({
        restoreId,
        mode: 'EXISTING_COMPANY',
        companyId: safeCompanyId,
        errorCode,
        safetyBackupId,
        dbCommitted,
        err,
      });

      // Validate actor userId exists in DB before writing CRITICAL failure audit log (LOW-3)
      let failureAuditUserId: string | null = null;
      if (UUID_REGEX.test(params.actor.userId)) {
        try {
          const existingActor = await db.user.findUnique({
            where: { id: params.actor.userId },
            select: { id: true, companyId: true },
          });
          if (existingActor && existingActor.companyId === safeCompanyId) {
            failureAuditUserId = existingActor.id;
          }
        } catch {
          failureAuditUserId = null;
        }
      }

      await db.auditLog
        .create({
          data: {
            companyId: safeCompanyId,
            userId: failureAuditUserId,
            action: 'COMPANY_RESTORE_FAILED',
            entity: 'CompanyRestore',
            entityId: restoreId,
            severity: 'CRITICAL',
            correlationId: params.actor.correlationId ?? null,
            ipAddress: params.actor.ipAddress ?? null,
            userAgent: params.actor.userAgent ?? null,
            details: JSON.stringify({
              mode: 'EXISTING_COMPANY',
              restoreId,
              actorUserId: params.actor.userId,
              sourceBackupId: preValidationSummary.backupId,
              safetyBackupId,
              dbCommitted,
              commitOutcomeUncertain,
              errorCode,
              errorSummary: sanitizeErrorMessage(err),
            }),
          },
        })
        .catch((auditErr) => {
          console.error(
            `[RestoreService] Failed to persist COMPANY_RESTORE_FAILED audit entry for ${restoreId}:`,
            sanitizeErrorMessage(auditErr)
          );
        });

      if (commitOutcomeUncertain) {
        throw new RestoreServiceError(
          'RESTORE_COMMIT_OUTCOME_UNCERTAIN',
          `Company restore transaction failed with an uncertain PostgreSQL commit outcome (${sanitizeErrorMessage(err)}). Recovery journal and staged files have been preserved; run RestoreReconcilerService or restart once PostgreSQL is reachable.`,
          500,
          {
            restoreId,
            safetyBackupId,
            safetyBackupArchivePath,
            recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId, {
              postCommitFilePending: true,
            }),
          }
        );
      }

      if (dbCommitted) {
        throw new RestoreServiceError(
          'FILE_PROMOTION_PENDING_RECOVERY',
          `Company database restore committed, but live file promotion is pending recovery: ${sanitizeErrorMessage(err)}`,
          500,
          {
            restoreId,
            safetyBackupId,
            safetyBackupArchivePath,
            recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId, {
              postCommitFilePending: true,
            }),
          }
        );
      }

      if (err instanceof RestoreServiceError) {
        if (!err.safetyBackupId && safetyBackupId) {
          throw new RestoreServiceError(err.code, err.message, err.statusCode, {
            restoreId,
            safetyBackupId,
            safetyBackupArchivePath,
            recoveryProcedure:
              err.recoveryProcedure.length > 0
                ? err.recoveryProcedure
                : buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
            details: err.details,
          });
        }
        throw err;
      }
      if (err instanceof RestoreValidationError) {
        throw err;
      }
      if (err instanceof RestoreAccountingVerificationError) {
        throw new RestoreServiceError(
          'ACCOUNTING_INTEGRITY_VIOLATION',
          err.message,
          422,
          {
            restoreId,
            safetyBackupId,
            safetyBackupArchivePath,
            recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
            details: { violations: err.violations },
          }
        );
      }
      if (err instanceof RestoreFileError) {
        throw new RestoreServiceError(
          'FILE_RESTORE_FAILED',
          err.message,
          err.statusCode,
          {
            restoreId,
            safetyBackupId,
            safetyBackupArchivePath,
            recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
          }
        );
      }
      throw new RestoreServiceError(
        'RESTORE_TRANSACTION_FAILED',
        `Existing-company restore failed and was rolled back cleanly: ${sanitizeErrorMessage(err)}`,
        500,
        {
          restoreId,
          safetyBackupId,
          safetyBackupArchivePath,
          recoveryProcedure: buildRecoveryProcedure('EXISTING_COMPANY', safetyBackupId),
        }
      );
    } finally {
      if (bundle) {
        bundle.dispose();
      }
      if (stagedFiles && !dbCommitted && !commitOutcomeUncertain) {
        await stagedFiles.cleanup();
      }
    }
  }
}
