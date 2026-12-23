import { PrismaClient } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import { sanitizeSensitiveText } from './audit.service.js';
import { BackupStorageRootConfig } from './backup-storage.service.js';
import { BackupUploadStagingService } from './backup-upload-staging.service.js';
import {
  FileArea,
  StagedCompanyFileRestore,
} from './restore-file.service.js';
import {
  CorruptJournalEntry,
  RestoreJournalError,
  RestoreJournalRecord,
  RestoreJournalService,
} from './restore-journal.service.js';

/**
 * CoreERP Crash-Recovery Startup & On-Demand Restore Reconciler (Phase 11C — CRITICAL-1 / HIGH-2)
 *
 * Deterministically reconciles interrupted company restores left behind by `SIGKILL`,
 * OOM kills, container restarts, power loss, or transient filesystem promotion failures:
 *
 * 1. Scans `<storageRoot>/.restore-journal/` for pending restore journals.
 * 2. For each journal, queries PostgreSQL for the durable commit witness created inside
 *    the restore transaction:
 *      `AuditLog(companyId, action='COMPANY_RESTORE_COMPLETED', entity='CompanyRestore', entityId=restoreId)`
 * 3. Decision Matrix:
 *    - Database query fails / outcome uncertain -> preserve ALL recovery artifacts & journal;
 *      keep readiness and affected company operations blocked.
 *    - NO commit witness found -> DB rolled back (never committed). Ensure original live files
 *      are intact (restoring any rollback dir if present), remove only safely identifiable
 *      temporary staging data, and remove the resolved journal.
 *    - Commit witness FOUND -> DB durably committed to NEW state. Verify staged/live file SHA-256
 *      hashes, roll forward any remaining area promotion (`receipts`, `branding`), mark journal
 *      `COMPLETED`, clean up rollback/staging run directories, and remove the resolved journal.
 *    - Corrupt journal files -> NEVER deleted; reported as unresolved and block readiness,
 *      business routes, schedulers, and backup/restore operations.
 */

export interface ReconciledJournalOutcome {
  restoreId: string;
  companyId: string;
  mode: RestoreJournalRecord['mode'];
  initialState: RestoreJournalRecord['state'];
  dbCommitWitnessFound: boolean;
  resolution: 'ROLLED_FORWARD' | 'CLEANED_UNCOMMITTED' | 'CLEANED_COMPLETED' | 'FAILED_PRESERVED';
  error?: string;
}

export interface RestoreReconciliationReport {
  reconciledCount: number;
  failedCount: number;
  corruptJournalCount: number;
  outcomes: ReconciledJournalOutcome[];
  corruptEntries: CorruptJournalEntry[];
  completedAt: string;
}

export type StartupReconciliationState = 'PENDING' | 'DB_UNAVAILABLE' | 'BLOCKED' | 'READY';

export interface StartupReadinessSnapshot {
  enforced: boolean;
  ready: boolean;
  state: StartupReconciliationState;
  unresolvedJournalCount: number;
  corruptJournalCount: number;
  lastError: string | null;
}

export interface StartupReconciliationLifecycleOptions {
  prismaClient?: PrismaClient;
  storageConfig?: BackupStorageRootConfig;
  checkDbHealth?: () => Promise<{ status: string; error?: string; latencyMs?: number }>;
  onReady?: () => void;
  retryIntervalMs?: number;
}

const DEFAULT_STARTUP_RETRY_INTERVAL_MS = 3_000;

export class RestoreReconcilerService {
  private static startupGateExplicitlyEnabled = false;
  private static startupState: StartupReconciliationState = 'PENDING';
  private static startupOptions: StartupReconciliationLifecycleOptions | null = null;
  private static onReadyFired = false;
  private static lastStartupError: string | null = null;
  private static lastUnresolvedJournalCount = 0;
  private static lastCorruptJournalCount = 0;
  private static startupRetryTimer: NodeJS.Timeout | null = null;
  private static inFlightStartupAttempt: Promise<StartupReadinessSnapshot> | null = null;

  private static legacyStartupPromise: Promise<RestoreReconciliationReport | null> | null = null;
  private static legacyStartupCompleted = false;
  private static activeReconciliation: Promise<RestoreReconciliationReport> | null = null;

  /**
   * Returns true whenever the fail-closed HTTP/scheduler/readiness startup gate is active:
   * - ALWAYS active outside `NODE_ENV === 'test'`.
   * - Active inside `NODE_ENV === 'test'` whenever `startStartupLifecycle()` or
   *   `enableStartupGateForTesting()` was invoked.
   */
  static isStartupGateEnforced(): boolean {
    return process.env.NODE_ENV !== 'test' || this.startupGateExplicitlyEnabled;
  }

  /**
   * Explicitly enables the fail-closed startup gate in tests without starting timers.
   */
  static enableStartupGateForTesting(options?: StartupReconciliationLifecycleOptions): void {
    this.startupGateExplicitlyEnabled = true;
    this.startupState = 'PENDING';
    this.onReadyFired = false;
    this.lastStartupError = null;
    this.lastUnresolvedJournalCount = 0;
    this.lastCorruptJournalCount = 0;
    if (options) {
      this.startupOptions = options;
    }
  }

  /**
   * Begins the fail-closed server startup reconciliation lifecycle:
   * - Immediately blocks `/api/ready`, business HTTP routes, and background schedulers.
   * - Runs initial PostgreSQL probe + restore reconciliation.
   * - If PostgreSQL is unavailable at boot, NEVER marks reconciliation completed; schedules
   *   periodic retry and allows `/api/ready` or manual retry to recover as soon as DB is up.
   * - Fires `onReady()` AT MOST ONCE and ONLY after reconciliation succeeds with zero
   *   unresolved or corrupt journals.
   */
  static startStartupLifecycle(
    options: StartupReconciliationLifecycleOptions
  ): Promise<StartupReadinessSnapshot> {
    this.stopStartupRetryTimer();
    this.startupGateExplicitlyEnabled = true;
    this.startupOptions = options;
    this.startupState = 'PENDING';
    this.onReadyFired = false;
    this.lastStartupError = null;
    this.lastUnresolvedJournalCount = 0;
    this.lastCorruptJournalCount = 0;

    return this.runStartupReconciliationAttempt();
  }

  /**
   * Stops any background delayed-DB retry timer (called during graceful server shutdown).
   */
  static stopStartupLifecycle(): void {
    this.stopStartupRetryTimer();
    BackupUploadStagingService.stopAllRetryTimers();
  }

  private static stopStartupRetryTimer(): void {
    if (this.startupRetryTimer) {
      clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = null;
    }
  }

  private static scheduleStartupRetry(): void {
    if (this.startupRetryTimer || !this.startupOptions) {
      return;
    }
    const intervalMs = this.startupOptions.retryIntervalMs ?? DEFAULT_STARTUP_RETRY_INTERVAL_MS;
    if (intervalMs <= 0) {
      return;
    }
    this.startupRetryTimer = setTimeout(() => {
      this.startupRetryTimer = null;
      if (this.startupState === 'READY' || !this.startupOptions) {
        return;
      }
      void this.runStartupReconciliationAttempt();
    }, intervalMs);
    if (typeof this.startupRetryTimer.unref === 'function') {
      this.startupRetryTimer.unref();
    }
  }

  private static fireOnReadyOnce(): void {
    if (this.onReadyFired) {
      return;
    }
    this.onReadyFired = true;
    const cb = this.startupOptions?.onReady;
    if (cb) {
      try {
        cb();
      } catch (err) {
        console.error(
          '[RestoreReconciler] onReady startup callback failed:',
          sanitizeSensitiveText(err instanceof Error ? err.message : String(err))
        );
      }
    }
  }

  /**
   * Executes a single serialized startup reconciliation attempt.
   * Safe and idempotent to call concurrently from boot timer, `/api/ready`, or manual retry:
   * concurrent callers share the in-flight promise so duplicate promotion/cleanup never occurs.
   */
  static async runStartupReconciliationAttempt(overrideOptions?: {
    prismaClient?: PrismaClient;
    storageConfig?: BackupStorageRootConfig;
  }): Promise<StartupReadinessSnapshot> {
    if (this.inFlightStartupAttempt) {
      return await this.inFlightStartupAttempt;
    }

    const attempt = this.executeStartupReconciliationAttempt(overrideOptions).finally(() => {
      this.inFlightStartupAttempt = null;
    });
    this.inFlightStartupAttempt = attempt;
    return await attempt;
  }

  private static async executeStartupReconciliationAttempt(overrideOptions?: {
    prismaClient?: PrismaClient;
    storageConfig?: BackupStorageRootConfig;
  }): Promise<StartupReadinessSnapshot> {
    const prismaClient = overrideOptions?.prismaClient ?? this.startupOptions?.prismaClient ?? defaultPrisma;
    const storageConfig = overrideOptions?.storageConfig ?? this.startupOptions?.storageConfig;

    try {
      if (this.startupOptions?.checkDbHealth) {
        const dbHealth = await this.startupOptions.checkDbHealth();
        if (dbHealth.status !== 'connected') {
          this.startupState = 'DB_UNAVAILABLE';
          this.lastStartupError = sanitizeSensitiveText(
            dbHealth.error || 'PostgreSQL is not yet reachable.'
          );
          this.scheduleStartupRetry();
          return this.getReadinessStatus();
        }
      } else {
        // Direct lightweight DB probe when no custom checkDbHealth callback is configured
        await prismaClient.$queryRawUnsafe('SELECT 1');
      }

      const report = await this.reconcilePendingRestores({
        prismaClient,
        storageConfig,
      });

      // Re-verify disk state after reconciliation to confirm zero unresolved or corrupt journals remain
      const postList = await RestoreJournalService.listJournals(storageConfig);
      const unresolvedCount = Math.max(report.failedCount, postList.journals.length);
      const corruptCount = Math.max(report.corruptJournalCount, postList.corruptEntries.length);

      this.lastUnresolvedJournalCount = unresolvedCount;
      this.lastCorruptJournalCount = corruptCount;

      if (unresolvedCount > 0 || corruptCount > 0) {
        this.startupState = 'BLOCKED';
        this.lastStartupError = sanitizeSensitiveText(
          `Restore reconciliation blocked: ${unresolvedCount} unresolved journal(s), ${corruptCount} corrupt journal(s).`
        );
        return this.getReadinessStatus();
      }

      // Run automatic stale upload cleanup before enabling upload traffic.
      // Per-file EBUSY/EACCES errors are isolated inside runStartupCleanup() and do NOT block
      // unrelated business startup; transient staging dir errors trigger automatic retry while
      // keeping upload endpoints fail-closed (503) and accurately surfaced on /api/ready (F-2).
      await BackupUploadStagingService.runStartupCleanup(storageConfig, {
        retryIntervalMs: this.startupOptions?.retryIntervalMs,
      });

      this.startupState = 'READY';
      this.lastStartupError = null;
      this.stopStartupRetryTimer();
      this.fireOnReadyOnce();
      return this.getReadinessStatus();
    } catch (err) {
      const safeErr = sanitizeSensitiveText(err instanceof Error ? err.message : String(err));
      // Distinguish connectivity failure from journal/reconciliation errors
      const errCode = (err as { code?: string })?.code;
      const isJournalFailure =
        err instanceof RestoreJournalError ||
        errCode === 'INVALID_JOURNAL' ||
        errCode === 'SYMLINK_REJECTED';

      if (isJournalFailure) {
        this.startupState = 'BLOCKED';
        this.lastCorruptJournalCount = Math.max(1, this.lastCorruptJournalCount);
        this.lastStartupError = safeErr;
      } else {
        this.startupState = 'DB_UNAVAILABLE';
        this.lastStartupError = safeErr;
        this.scheduleStartupRetry();
      }
      return this.getReadinessStatus();
    }
  }

  /**
   * Returns current synchronous startup readiness snapshot.
   */
  static getReadinessStatus(): StartupReadinessSnapshot {
    const enforced = this.isStartupGateEnforced();
    if (!enforced) {
      return {
        enforced: false,
        ready: true,
        state: 'READY',
        unresolvedJournalCount: 0,
        corruptJournalCount: 0,
        lastError: null,
      };
    }

    return {
      enforced: true,
      ready: this.startupState === 'READY',
      state: this.startupState,
      unresolvedJournalCount: this.lastUnresolvedJournalCount,
      corruptJournalCount: this.lastCorruptJournalCount,
      lastError: this.lastStartupError,
    };
  }

  /**
   * Evaluates readiness (retrying reconciliation if DB was previously unavailable or retrying
   * after recovery intervention) and inspects on-disk journals so `/api/ready` NEVER reports
   * ready while unresolved or corrupt journals exist.
   */
  static async evaluateReadiness(options?: {
    prismaClient?: PrismaClient;
    storageConfig?: BackupStorageRootConfig;
    attemptReconcileIfNotReady?: boolean;
  }): Promise<StartupReadinessSnapshot> {
    const enforced = this.isStartupGateEnforced();
    const storageConfig = options?.storageConfig ?? this.startupOptions?.storageConfig;

    if (!enforced) {
      return this.getReadinessStatus();
    }

    if (this.startupState !== 'READY' && options?.attemptReconcileIfNotReady !== false) {
      return await this.runStartupReconciliationAttempt({
        prismaClient: options?.prismaClient,
        storageConfig,
      });
    }

    // Even after startup succeeded, verify no unresolved/corrupt restore journal appeared at runtime
    if (this.startupState === 'READY') {
      try {
        const listed = await RestoreJournalService.listJournals(storageConfig);
        if (listed.journals.length > 0 || listed.corruptEntries.length > 0) {
          this.lastUnresolvedJournalCount = listed.journals.length;
          this.lastCorruptJournalCount = listed.corruptEntries.length;
          return {
            enforced: true,
            ready: false,
            state: 'BLOCKED',
            unresolvedJournalCount: listed.journals.length,
            corruptJournalCount: listed.corruptEntries.length,
            lastError: `Unresolved restore journal(s) detected on disk (${listed.journals.length} pending, ${listed.corruptEntries.length} corrupt).`,
          };
        }
      } catch (err) {
        return {
          enforced: true,
          ready: false,
          state: 'BLOCKED',
          unresolvedJournalCount: 0,
          corruptJournalCount: 1,
          lastError: sanitizeSensitiveText(err instanceof Error ? err.message : String(err)),
        };
      }
    }

    return this.getReadinessStatus();
  }

  /**
   * Registers an external startup reconciliation promise (backward-compatible helper).
   * Note: a `null` result (e.g., DB unreachable) does NOT mark startup reconciliation complete.
   */
  static registerStartupReconciliation(
    promise: Promise<RestoreReconciliationReport | null>
  ): void {
    this.startupGateExplicitlyEnabled = true;
    this.startupState = 'PENDING';
    this.legacyStartupCompleted = false;
    this.legacyStartupPromise = promise
      .then((report) => {
        if (!report) {
          this.startupState = 'DB_UNAVAILABLE';
          return null;
        }
        this.lastUnresolvedJournalCount = report.failedCount;
        this.lastCorruptJournalCount = report.corruptJournalCount;
        if (report.failedCount > 0 || report.corruptJournalCount > 0) {
          this.startupState = 'BLOCKED';
        } else {
          this.startupState = 'READY';
          this.legacyStartupCompleted = true;
          this.fireOnReadyOnce();
        }
        return report;
      })
      .catch((err) => {
        this.startupState = 'DB_UNAVAILABLE';
        this.lastStartupError = sanitizeSensitiveText(
          err instanceof Error ? err.message : String(err)
        );
        return null;
      });
  }

  /**
   * Awaits any in-flight startup reconciliation before permitting backup/restore operations.
   */
  static async waitForStartupReconciliation(): Promise<void> {
    if (this.inFlightStartupAttempt) {
      await this.inFlightStartupAttempt;
    }
    if (this.legacyStartupPromise && !this.legacyStartupCompleted) {
      await this.legacyStartupPromise;
    }
  }

  /**
   * Resets startup gate state (strictly for isolated unit/integration tests).
   */
  static resetStartupStateForTesting(): void {
    this.stopStartupRetryTimer();
    this.startupGateExplicitlyEnabled = false;
    this.startupState = 'PENDING';
    this.startupOptions = null;
    this.onReadyFired = false;
    this.lastStartupError = null;
    this.lastUnresolvedJournalCount = 0;
    this.lastCorruptJournalCount = 0;
    this.inFlightStartupAttempt = null;
    this.legacyStartupPromise = null;
    this.legacyStartupCompleted = false;
    this.activeReconciliation = null;
    BackupUploadStagingService.resetStateForTesting();
  }

  /**
   * Queries PostgreSQL for the durable restore commit witness written inside the restore transaction.
   * Throws on DB connectivity/query error so reconciliation fails closed without deleting data.
   */
  private static async hasCommittedRestoreWitness(
    db: PrismaClient,
    companyId: string,
    restoreId: string
  ): Promise<boolean> {
    const witness = await db.auditLog.findFirst({
      where: {
        companyId,
        action: 'COMPANY_RESTORE_COMPLETED',
        entity: 'CompanyRestore',
        entityId: restoreId,
      },
      select: { id: true },
    });
    return witness !== null;
  }

  /**
   * Reconciles all pending restore journals in `<storageRoot>/.restore-journal/`.
   * Safe and idempotent to call on server boot, before backup/restore recovery, or manually.
   */
  static async reconcilePendingRestores(options?: {
    prismaClient?: PrismaClient;
    storageConfig?: BackupStorageRootConfig;
    companyId?: string;
  }): Promise<RestoreReconciliationReport> {
    // Serialize concurrent reconciliation calls inside the same process
    if (this.activeReconciliation && !options?.storageConfig && !options?.companyId) {
      return await this.activeReconciliation;
    }

    const run = this.executeReconciliation(options);
    if (!options?.storageConfig && !options?.companyId) {
      this.activeReconciliation = run.finally(() => {
        this.activeReconciliation = null;
      });
      return await this.activeReconciliation;
    }
    return await run;
  }

  private static async executeReconciliation(options?: {
    prismaClient?: PrismaClient;
    storageConfig?: BackupStorageRootConfig;
    companyId?: string;
  }): Promise<RestoreReconciliationReport> {
    const db = options?.prismaClient ?? defaultPrisma;
    const storageConfig = options?.storageConfig;

    await RestoreJournalService.cleanupStaleJournalTemps(storageConfig).catch(() => undefined);

    const listed = await RestoreJournalService.listJournals(storageConfig);
    const targetJournals = options?.companyId
      ? listed.journals.filter((j) => j.companyId === options.companyId)
      : listed.journals;

    const outcomes: ReconciledJournalOutcome[] = [];
    let reconciledCount = 0;
    let failedCount = 0;

    for (const initialJournal of targetJournals) {
      let journal = initialJournal;
      let dbCommitted = false;

      try {
        // Step 1: Determine authoritative PostgreSQL outcome (throws if DB is unreachable/uncertain)
        dbCommitted = await this.hasCommittedRestoreWitness(
          db,
          journal.companyId,
          journal.restoreId
        );
      } catch (dbErr) {
        const message = sanitizeSensitiveText(
          dbErr instanceof Error ? dbErr.message : 'Database lookup failed'
        );
        console.error(
          `[RestoreReconciler] Database outcome uncertain for restore ${journal.restoreId} (company ${journal.companyId}); preserving all recovery artifacts: ${message}`
        );
        failedCount += 1;
        outcomes.push({
          restoreId: journal.restoreId,
          companyId: journal.companyId,
          mode: journal.mode,
          initialState: initialJournal.state,
          dbCommitWitnessFound: false,
          resolution: 'FAILED_PRESERVED',
          error: `Database outcome uncertain: ${message}`,
        });
        continue;
      }

      if (!dbCommitted) {
        // Case A: PostgreSQL did NOT commit -> preserve original DB & live files; clean staging only
        try {
          for (const area of ['branding', 'receipts'] as const) {
            await StagedCompanyFileRestore.reconcileAbortedAreaFromJournal(
              journal,
              area,
              storageConfig
            );
          }
          await StagedCompanyFileRestore.removeCompletedJournalRunDirs(journal, storageConfig);
          await RestoreJournalService.deleteJournal(journal.restoreId, storageConfig);

          reconciledCount += 1;
          outcomes.push({
            restoreId: journal.restoreId,
            companyId: journal.companyId,
            mode: journal.mode,
            initialState: initialJournal.state,
            dbCommitWitnessFound: false,
            resolution: 'CLEANED_UNCOMMITTED',
          });
        } catch (err) {
          const message = sanitizeSensitiveText(
            err instanceof Error ? err.message : 'Failed to clean uncommitted restore'
          );
          journal = await RestoreJournalService.transitionJournal(
            journal,
            { state: 'PROMOTION_PENDING_RECOVERY', lastError: message },
            storageConfig
          ).catch(() => journal);
          console.error(
            `[RestoreReconciler] Failed to reconcile uncommitted restore ${journal.restoreId}; recovery artifacts preserved: ${message}`
          );
          failedCount += 1;
          outcomes.push({
            restoreId: journal.restoreId,
            companyId: journal.companyId,
            mode: journal.mode,
            initialState: initialJournal.state,
            dbCommitWitnessFound: false,
            resolution: 'FAILED_PRESERVED',
            error: message,
          });
        }
        continue;
      }

      // Case B: PostgreSQL COMMITTED -> verify & roll forward any remaining area promotion
      try {
        if (journal.state !== 'COMPLETED') {
          journal = await RestoreJournalService.transitionJournal(
            journal,
            { state: 'PROMOTING', lastError: null },
            storageConfig
          );
        }

        let performedPromotion = false;
        const areas: FileArea[] = ['receipts', 'branding'];
        for (const area of areas) {
          const areaOutcome = await StagedCompanyFileRestore.reconcileCommittedAreaFromJournal(
            journal,
            area,
            storageConfig
          );
          if (areaOutcome.action === 'PROMOTED') {
            performedPromotion = true;
          }
          journal = await RestoreJournalService.transitionJournal(
            journal,
            {
              state: journal.state === 'COMPLETED' ? 'COMPLETED' : 'PROMOTING',
              areaStatus: {
                ...journal.areaStatus,
                [area]: 'PROMOTED',
              },
              lastError: null,
            },
            storageConfig
          );
        }

        // All areas verified on live filesystem -> durably mark COMPLETED, clean run dirs, remove journal
        journal = await RestoreJournalService.transitionJournal(
          journal,
          { state: 'COMPLETED', lastError: null },
          storageConfig
        );
        await StagedCompanyFileRestore.removeCompletedJournalRunDirs(journal, storageConfig);
        await RestoreJournalService.deleteJournal(journal.restoreId, storageConfig);

        reconciledCount += 1;
        outcomes.push({
          restoreId: journal.restoreId,
          companyId: journal.companyId,
          mode: journal.mode,
          initialState: initialJournal.state,
          dbCommitWitnessFound: true,
          resolution:
            initialJournal.state === 'COMPLETED' && !performedPromotion
              ? 'CLEANED_COMPLETED'
              : 'ROLLED_FORWARD',
        });
      } catch (err) {
        const message = sanitizeSensitiveText(
          err instanceof Error ? err.message : 'Failed to roll forward committed restore'
        );
        await RestoreJournalService.transitionJournal(
          journal,
          { state: 'PROMOTION_PENDING_RECOVERY', lastError: message },
          storageConfig
        ).catch(() => undefined);
        console.error(
          `[RestoreReconciler] Failed to roll forward committed restore ${journal.restoreId}; staging, rollback, and journal preserved: ${message}`
        );
        failedCount += 1;
        outcomes.push({
          restoreId: journal.restoreId,
          companyId: journal.companyId,
          mode: journal.mode,
          initialState: initialJournal.state,
          dbCommitWitnessFound: true,
          resolution: 'FAILED_PRESERVED',
          error: message,
        });
      }
    }

    return {
      reconciledCount,
      failedCount,
      corruptJournalCount: listed.corruptEntries.length,
      outcomes,
      corruptEntries: listed.corruptEntries,
      completedAt: new Date().toISOString(),
    };
  }

  /**
   * Fail-closed operational pre-check invoked by `BackupService` and `RestoreService` before
   * reading/mutating backups or restoring company data:
   * 1. Awaits startup reconciliation if still running.
   * 2. Rejects operation with `UNRESOLVED_RESTORE_JOURNAL` (409) if any unresolved or corrupt
   *    restore journal exists for `companyId`.
   */
  static async assertReadyForBackupOrRestore(
    companyId: string | null,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    await this.waitForStartupReconciliation();
    await RestoreJournalService.assertNoUnresolvedJournalsForCompany(companyId, storageConfig);
  }
}

export { RestoreJournalError };
