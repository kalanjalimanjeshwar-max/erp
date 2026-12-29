/**
 * CoreERP Phase 12B Batch 1 — Isolated PostgreSQL 16 Unified Persistent In-App Notifications Integration Test
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL pointing to isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or standard unit-test databases.
 * 3. Uses `IntegrationFixtureScope` for strict tenant isolation (zero multi-company wipes,
 *    zero table truncation, ownership-tracked cleanup).
 * 4. Verifies against real PostgreSQL 16:
 *    - Notification_audience_target_chk CHECK constraint enforcement.
 *    - Composite FK Notification_targetUserId_companyId_fkey rejecting cross-tenant target users.
 *    - End-to-end NotificationService persistence, deduplication, role/tenant isolation, read/dismiss/read-all.
 *    - BackupService + RestoreValidatorService compatibility with Notification.audience and targetUserId.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { NotificationService } from '../../src/server/services/notification.service.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import { AuthUser } from '../../src/shared/types.js';
import {
  getExpectedPrismaMigrations,
  validateAppliedMigrations,
} from '../../src/server/db/staging-safety.js';
import {
  assertIntegrationDbReady,
  assertPgConstraintRejection,
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  disconnectIntegrationClients,
  IntegrationFixtureScope,
  INTEGRATION_TEST_DB_NAME,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

const BACKUP_PASSPHRASE = 'PG16-Phase12B-Notif-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };

describe('Phase 12B Batch 1 — Isolated PostgreSQL 16 Unified Persistent Notifications Integration Test', () => {
  let testPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';
  let isDbConnected = false;
  let blockedReason = '';
  const activeScopes: IntegrationFixtureScope[] = [];

  beforeAll(async () => {
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p12b-notif-'));

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 12B Batch 1 Unified Notifications PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason = `PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} (${probe.code || 'UNREACHABLE'}).`;
      return;
    }

    try {
      testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
      await testPrisma.$connect();

      const ver = await testPrisma.$queryRaw<Array<{ ver: string; db: string }>>`
        SELECT version() AS ver, current_database() AS db
      `;
      if (!String(ver[0]?.ver || '').includes('PostgreSQL 16') || ver[0]?.db !== INTEGRATION_TEST_DB_NAME) {
        blockedReason = `Unexpected database target: ${ver[0]?.db} / ${ver[0]?.ver}`;
        return;
      }
      isDbConnected = true;
    } catch (err) {
      blockedReason = `Unable to connect to isolated PG16: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];

    try {
      for (const scope of activeScopes) {
        if (testPrisma && isDbConnected) {
          const scopeErrors = await scope.cleanup(testPrisma, { returnErrors: true });
          cleanupErrors.push(...scopeErrors);
        }
      }
    } finally {
      try {
        if (testPrisma && isDbConnected) {
          await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
        }
      } catch (err) {
        cleanupErrors.push(
          `disconnectIntegrationClients: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      try {
        await resetPrismaClientForTesting();
      } catch (err) {
        cleanupErrors.push(
          `resetPrismaClientForTesting: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (tmpStorageRoot) {
        try {
          await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true });
        } catch (err) {
          cleanupErrors.push(
            `tmpStorageRoot cleanup (${tmpStorageRoot}): ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    }

    throwIfCleanupErrors(cleanupErrors, 'phase12b-notifications-pg afterAll');
  });

  it('enforces PG16 audience/target CHECK constraint, composite tenant FK, persistent read/dismiss/read-all state, and backup+restore round-trip', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    const scopeA = createIntegrationFixtureScope('NFA', 'phase12b-notif-a');
    const scopeB = createIntegrationFixtureScope('NFB', 'phase12b-notif-b');
    activeScopes.push(scopeA, scopeB);

    const companyA = await scopeA.createCompany(testPrisma, {
      name: 'Notif Test Corp A',
      currency: 'USD',
      timezone: 'UTC',
    });
    const companyB = await scopeB.createCompany(testPrisma, {
      name: 'Notif Test Corp B',
      currency: 'USD',
      timezone: 'UTC',
    });

    const superAdminA = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Super Admin A',
      role: 'SUPER_ADMIN',
      email: `super-${scopeA.tokens.userEmail}`,
    });
    const empA1 = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Employee A1',
      role: 'EMPLOYEE',
      email: `emp1-${scopeA.tokens.userEmail}`,
    });
    const empA2 = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Employee A2',
      role: 'EMPLOYEE',
      email: `emp2-${scopeA.tokens.userEmail}`,
    });
    const empB1 = await scopeB.createUser(testPrisma, {
      companyId: companyB.id,
      fullName: 'Employee B1',
      role: 'EMPLOYEE',
      email: `emp1-${scopeB.tokens.userEmail}`,
    });

    const toActor = (u: {
      id: string;
      companyId: string;
      email: string;
      fullName: string;
      role: AuthUser['role'];
      isActive: boolean;
      tokenVersion?: number;
    }): AuthUser => ({
      id: u.id,
      userId: u.id,
      companyId: u.companyId,
      email: u.email,
      fullName: u.fullName,
      role: u.role,
      isActive: u.isActive,
      tokenVersion: u.tokenVersion ?? 1,
    });

    const actorSuperAdminA = toActor(superAdminA);
    const actorEmpA1 = toActor(empA1);
    const actorEmpA2 = toActor(empA2);
    const actorEmpB1 = toActor(empB1);

    const companyAId: string = String(companyA.id);
    const superAdminAId: string = String(superAdminA.id);
    const empB1Id: string = String(empB1.id);

    // 0a. Dynamically verify ALL repository Prisma migrations (including Phase 12B and any future migrations)
    // are cleanly applied in _prisma_migrations with zero failed, unfinished, missing, or unexpected entries
    const expectedMigrations = getExpectedPrismaMigrations();
    const appliedMigrations = await testPrisma.$queryRaw<
      Array<{
        migration_name: string;
        finished_at: Date | null;
        rolled_back_at: Date | null;
        applied_steps_count: number | null;
      }>
    >`
      SELECT migration_name, finished_at, rolled_back_at, applied_steps_count
      FROM "_prisma_migrations"
    `;
    const migrationHistory = validateAppliedMigrations(expectedMigrations, appliedMigrations);
    if (!migrationHistory.valid) {
      throw new Error(
        `[PG16 MIGRATION LIFECYCLE FAILED] ${migrationHistory.error} ` +
          '(Run via `npm run test:integration:notifications` or `npm run db:migrate:target -- --target integration --execute`.)'
      );
    }

    // 0b. Verify both Phase 12B PostgreSQL 16 constraints exist in pg_constraint catalog
    const notificationConstraints = await testPrisma.$queryRaw<
      Array<{ conname: string; contype: string }>
    >`
      SELECT conname, contype::text AS contype
      FROM pg_constraint
      WHERE conrelid = '"Notification"'::regclass
        AND conname IN (
          'Notification_audience_target_chk',
          'Notification_targetUserId_companyId_fkey'
        )
      ORDER BY conname ASC
    `;
    expect(notificationConstraints).toEqual([
      { conname: 'Notification_audience_target_chk', contype: 'c' },
      { conname: 'Notification_targetUserId_companyId_fkey', contype: 'f' },
    ]);

    // 1. DB CHECK constraint rejects ADMIN_ONLY with targetUserId
    await assertPgConstraintRejection(
      testPrisma.notification.create({
        data: {
          companyId: companyAId,
          dedupeKey: 'PG_CHK_BAD_ADMIN',
          type: 'TEST',
          severity: 'INFO',
          audience: 'ADMIN_ONLY',
          targetUserId: superAdminAId,
          title: 'Invalid Admin Target',
          message: 'Must fail CHECK constraint.',
          actionUrl: '/payroll',
        },
      }),
      {
        label: 'Step 1: Notification_audience_target_chk rejects ADMIN_ONLY with non-null targetUserId',
        expectedConstraintName: 'Notification_audience_target_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /Notification_audience_target_chk|23514|check constraint/i,
      }
    );

    // 2. DB CHECK constraint rejects TARGET_USER with null targetUserId
    await assertPgConstraintRejection(
      testPrisma.notification.create({
        data: {
          companyId: companyAId,
          dedupeKey: 'PG_CHK_BAD_TARGET',
          type: 'TEST',
          severity: 'INFO',
          audience: 'TARGET_USER',
          targetUserId: null,
          title: 'Invalid Null Target',
          message: 'Must fail CHECK constraint.',
          actionUrl: '/self-service',
        },
      }),
      {
        label: 'Step 2: Notification_audience_target_chk rejects TARGET_USER with null targetUserId',
        expectedConstraintName: 'Notification_audience_target_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /Notification_audience_target_chk|23514|check constraint/i,
      }
    );

    // 3. DB composite FK rejects cross-company (targetUserId, companyId)
    await assertPgConstraintRejection(
      testPrisma.notification.create({
        data: {
          companyId: companyAId,
          dedupeKey: 'PG_FK_CROSS_TENANT',
          type: 'TEST',
          severity: 'INFO',
          audience: 'TARGET_USER',
          targetUserId: empB1Id,
          title: 'Cross-Tenant Target',
          message: 'Must fail composite FK constraint.',
          actionUrl: '/self-service',
        },
      }),
      {
        label: 'Step 3: Notification_targetUserId_companyId_fkey rejects cross-company targetUserId',
        expectedConstraintName: 'Notification_targetUserId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /Notification_targetUserId_companyId_fkey|23503|foreign key constraint/i,
      }
    );

    // 4. Service creates deduplicated ADMIN_ONLY and TARGET_USER notifications
    const adminNotif = await NotificationService.upsertNotification({
      companyId: companyA.id,
      dedupeKey: 'PG_ADMIN_PAYROLL',
      type: 'PAYROLL_MONTH_END_REMINDER',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Payroll Review Due',
      message: 'Please finalize December payroll.',
      actionUrl: '/payroll',
    });
    const emp1Notif = await NotificationService.upsertNotification({
      companyId: companyA.id,
      dedupeKey: 'PG_EMP1_NOTICE',
      type: 'EMPLOYEE_NOTICE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: empA1.id,
      title: 'Personal Notice for A1',
      message: 'Private notification for A1.',
      actionUrl: '/self-service',
    });

    // Role & tenant isolation checks
    expect((await NotificationService.listNotifications(actorEmpA1)).items.map((i) => i.id)).toEqual([
      emp1Notif.id,
    ]);
    expect((await NotificationService.listNotifications(actorEmpA2)).items).toEqual([]);
    expect((await NotificationService.listNotifications(actorEmpB1)).items).toEqual([]);
    expect(
      (await NotificationService.listNotifications(actorSuperAdminA)).items.map((i) => i.id)
    ).toEqual([adminNotif.id]);

    // Persistence of read + dismiss state across fresh queries
    const readRes = await NotificationService.markAsRead(actorEmpA1, emp1Notif.id);
    expect(readRes.isRead).toBe(true);
    expect(readRes.unreadCount).toBe(0);

    const afterRead = await NotificationService.listNotifications(actorEmpA1);
    expect(afterRead.items[0].isRead).toBe(true);
    expect(afterRead.unreadCount).toBe(0);

    const dismissRes = await NotificationService.dismissNotification(actorSuperAdminA, adminNotif.id);
    expect(dismissRes.isDismissed).toBe(true);
    expect(dismissRes.unreadCount).toBe(0);
    expect((await NotificationService.listNotifications(actorSuperAdminA)).items).toEqual([]);

    // 4b. PG16 markAllAsRead coverage across multiple unread notifications
    const adminNotif2 = await NotificationService.upsertNotification({
      companyId: companyA.id,
      dedupeKey: 'PG_ADMIN_BULK_1',
      type: 'SYSTEM_NOTICE',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Bulk Unread Alert 1',
      message: 'First bulk alert.',
      actionUrl: '/payroll',
    });
    const adminNotif3 = await NotificationService.upsertNotification({
      companyId: companyA.id,
      dedupeKey: 'PG_ADMIN_BULK_2',
      type: 'SYSTEM_NOTICE',
      severity: 'WARN',
      audience: 'ADMIN_ONLY',
      title: 'Bulk Unread Alert 2',
      message: 'Second bulk alert.',
      actionUrl: '/company',
    });
    expect((await NotificationService.listNotifications(actorSuperAdminA)).unreadCount).toBe(2);

    const readAllRes = await NotificationService.markAllAsRead(actorSuperAdminA);
    expect(readAllRes.markedReadCount).toBe(2);
    expect(readAllRes.unreadCount).toBe(0);

    const afterReadAll = await NotificationService.listNotifications(actorSuperAdminA);
    expect(afterReadAll.unreadCount).toBe(0);
    expect(afterReadAll.items.map((i) => i.id).sort()).toEqual(
      [adminNotif2.id, adminNotif3.id].sort()
    );
    expect(afterReadAll.items.every((i) => i.isRead)).toBe(true);

    // 4c. PG16 Batch 1: emitEmployeeNotificationSafely, pagination, unreadOnly, getUnreadCount & tenant isolation
    const skippedNoUser = await NotificationService.emitEmployeeNotificationSafely({
      companyId: companyA.id,
      targetUserId: null,
      dedupeKey: 'PG_SKIP_NO_USER',
      type: 'LEAVE_REQUEST_APPROVED',
      title: 'Should Skip',
      message: 'Should never be inserted.',
      actionUrl: '/leave',
    });
    expect(skippedNoUser).toEqual({
      delivered: false,
      skippedReason: 'MISSING_TARGET_USER_ID',
    });

    const emp1Leave = await NotificationService.emitEmployeeNotificationSafely({
      companyId: companyA.id,
      targetUserId: empA1.id,
      dedupeKey: 'PG_EMP1_LEAVE_APPROVED',
      type: 'LEAVE_REQUEST_APPROVED',
      severity: 'INFO',
      title: 'Leave Request Approved',
      message: 'Your Annual Leave request has been approved.',
      actionUrl: '/leave',
    });
    const emp1Expense = await NotificationService.emitEmployeeNotificationSafely({
      companyId: companyA.id,
      targetUserId: empA1.id,
      dedupeKey: 'PG_EMP1_EXPENSE_PAID',
      type: 'EXPENSE_CLAIM_PAID',
      severity: 'INFO',
      title: 'Expense Reimbursement Paid',
      message: 'Your expense claim payment has been completed.',
      actionUrl: '/expenses',
    });
    expect(emp1Leave.delivered).toBe(true);
    expect(emp1Expense.delivered).toBe(true);

    // Retry with the same dedupeKey updates in place without duplicating rows
    const emp1LeaveRetry = await NotificationService.emitEmployeeNotificationSafely({
      companyId: companyA.id,
      targetUserId: empA1.id,
      dedupeKey: 'PG_EMP1_LEAVE_APPROVED',
      type: 'LEAVE_REQUEST_APPROVED',
      severity: 'INFO',
      title: 'Leave Request Approved',
      message: 'Your Annual Leave request has been approved.',
      actionUrl: '/leave',
    });
    expect(emp1LeaveRetry.delivered).toBe(true);
    expect(emp1LeaveRetry.id).toBe(emp1Leave.id);
    expect(emp1LeaveRetry.created).toBe(false);

    // empA1 now has 3 active notifications (emp1Notif [read], emp1Leave [unread], emp1Expense [unread])
    expect(await NotificationService.getUnreadCount(actorEmpA1)).toBe(2);
    expect(await NotificationService.getUnreadCount(actorEmpA2)).toBe(0);
    expect(await NotificationService.getUnreadCount(actorEmpB1)).toBe(0);

    const emp1Page1 = await NotificationService.listNotifications(actorEmpA1, {
      limit: 2,
      offset: 0,
    });
    expect(emp1Page1.items).toHaveLength(2);
    expect(emp1Page1.total).toBe(3);
    expect(emp1Page1.unreadCount).toBe(2);
    expect(emp1Page1.hasMore).toBe(true);

    const emp1Page2 = await NotificationService.listNotifications(actorEmpA1, {
      limit: 2,
      offset: 2,
    });
    expect(emp1Page2.items).toHaveLength(1);
    expect(emp1Page2.total).toBe(3);
    expect(emp1Page2.hasMore).toBe(false);

    const emp1UnreadOnly = await NotificationService.listNotifications(actorEmpA1, {
      unreadOnly: true,
    });
    expect(emp1UnreadOnly.items).toHaveLength(2);
    expect(emp1UnreadOnly.items.every((item) => !item.isRead)).toBe(true);
    expect(emp1UnreadOnly.total).toBe(2);

    // 5. Backup + Archive Validation + Full RestoreService.restoreExistingCompany round-trip
    const backupResult = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(backupResult.backup).toBeDefined();
    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: companyA.id,
    });

    expect(bundle.summary.valid).toBe(true);
    expect(bundle.summary.tableCounts.Notification).toBe(6);
    expect(bundle.summary.tableCounts.NotificationUserState).toBe(4);
    bundle.dispose();

    // Mutate Company A post-backup AND seed a Company B sentinel notification
    const postBackupExtra = await NotificationService.upsertNotification({
      companyId: companyA.id,
      dedupeKey: 'PG_POST_BACKUP_EXTRA',
      type: 'SYSTEM_NOTICE',
      severity: 'INFO',
      audience: 'ADMIN_ONLY',
      title: 'Post-Backup Extra Alert',
      message: 'Must disappear after restore.',
      actionUrl: '/payroll',
    });
    await testPrisma.notificationUserState.deleteMany({
      where: { companyId: companyA.id, userId: empA1.id },
    });

    const companyBSentinel = await NotificationService.upsertNotification({
      companyId: companyB.id,
      dedupeKey: 'PG_COMPANY_B_SENTINEL',
      type: 'EMPLOYEE_NOTICE',
      severity: 'INFO',
      audience: 'TARGET_USER',
      targetUserId: empB1.id,
      title: 'Company B Sentinel Notice',
      message: 'Must remain untouched by Company A restore.',
      actionUrl: '/self-service',
    });

    // Execute full isolated RestoreService.restoreExistingCompany write-back for Company A
    const restoreRes = await RestoreService.restoreExistingCompany({
      targetCompanyId: companyA.id,
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: companyA.code,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(restoreRes.mode).toBe('EXISTING_COMPANY');
    expect(restoreRes.accountingVerification.verified).toBe(true);

    // Post-backup extra notification is gone; baseline Notification + NotificationUserState restored
    const extraAfterRestore = await testPrisma.notification.findUnique({
      where: { id: postBackupExtra.id },
    });
    expect(extraAfterRestore).toBeNull();

    const restoredAdminNotif = await testPrisma.notification.findUnique({
      where: { id: adminNotif.id },
    });
    expect(restoredAdminNotif?.audience).toBe('ADMIN_ONLY');
    expect(restoredAdminNotif?.targetUserId).toBeNull();

    const restoredEmp1Notif = await testPrisma.notification.findUnique({
      where: { id: emp1Notif.id },
    });
    expect(restoredEmp1Notif?.audience).toBe('TARGET_USER');
    expect(restoredEmp1Notif?.targetUserId).toBe(empA1.id);

    const restoredEmp1State = await testPrisma.notificationUserState.findUnique({
      where: { notificationId_userId: { notificationId: emp1Notif.id, userId: empA1.id } },
    });
    expect(restoredEmp1State?.isRead).toBe(true);

    // Company B data remains 100% isolated and untouched
    const companyBSentinelAfter = await testPrisma.notification.findUnique({
      where: { id: companyBSentinel.id },
    });
    expect(companyBSentinelAfter?.title).toBe('Company B Sentinel Notice');
  });
});
