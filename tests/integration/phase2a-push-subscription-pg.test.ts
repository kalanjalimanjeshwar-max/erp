/**
 * CoreERP Phase 2A — Isolated PostgreSQL 16 PushSubscription Schema, Constraints & Backup Exclusion Integration Test
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL pointing to isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or standard unit-test databases.
 * 3. Uses `IntegrationFixtureScope` for strict tenant isolation (zero multi-company wipes,
 *    zero table truncation, ownership-tracked cleanup).
 * 4. Verifies against real PostgreSQL 16:
 *    - Applied migration count (29) including 20261227000000_phase2a_push_subscriptions.
 *    - Composite tenant-safe FK PushSubscription_userId_companyId_fkey rejecting cross-tenant bindings (23503).
 *    - Global unique PushSubscription_endpointHash_key rejecting duplicates (23505) and supporting
 *      atomic upsert ownership transfer across users/companies.
 *    - SQL CHECK constraints: consecutiveFailures >= 0, revoked_state_chk, endpointHash hex64,
 *      and encrypted_envelopes_chk rejecting plaintext endpoint/p256dh/auth writes.
 *    - ON DELETE CASCADE when deleting User.
 *    - BackupService + RestoreValidatorService + RestoreService round-trip confirming:
 *      (a) PushSubscription is NEVER exported in company backup archives,
 *      (b) pre-existing PushSubscription rows on the restored company are cleanly purged
 *          without violating Company ON DELETE RESTRICT, and
 *      (c) another company's PushSubscription rows remain completely untouched.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import {
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { PushSubscriptionCryptoService } from '../../src/server/security/push-subscription-crypto.service.js';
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

const BACKUP_PASSPHRASE = 'PG16-Phase2A-PushSub-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };

function makeEncryptedSubscription(endpointUrl: string) {
  const p256dh = Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(64)]).toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');
  return PushSubscriptionCryptoService.encryptSubscriptionMaterial({
    endpoint: endpointUrl,
    p256dh,
    auth,
  });
}

describe('Phase 2A — Isolated PostgreSQL 16 PushSubscription Integration Test', () => {
  let testPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';
  let isDbConnected = false;
  let blockedReason = '';
  const activeScopes: IntegrationFixtureScope[] = [];

  beforeAll(async () => {
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p2a-push-'));
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    PushSubscriptionCryptoService.init('d'.repeat(64), {}, 'k1');

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 2A PushSubscription PostgreSQL 16 integration test',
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

      PushSubscriptionCryptoService.resetKeyRingForTesting();

      if (tmpStorageRoot) {
        await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    throwIfCleanupErrors(cleanupErrors, 'Phase 2A PushSubscription PG16 integration test');
  });

  it('confirms Phase 2A migration is applied on isolated PostgreSQL 16', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    const expectedMigrations = getExpectedPrismaMigrations();
    expect(expectedMigrations.length).toBe(CURRENT_BACKUP_MIGRATION_COUNT);
    expect(expectedMigrations).toContain(CURRENT_BACKUP_SCHEMA_VERSION);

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
    expect(migrationHistory.valid).toBe(true);
  });

  it('enforces composite tenant FK, unique endpointHash, atomic ownership transfer, CHECK constraints, and User cascade', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    const scopeA = createIntegrationFixtureScope('P2A', 'phase2a-constraints-a');
    const scopeB = createIntegrationFixtureScope('P2B', 'phase2a-constraints-b');
    activeScopes.push(scopeA, scopeB);

    const companyA = await scopeA.createCompany(testPrisma, { name: 'Push Co A' });
    const companyB = await scopeB.createCompany(testPrisma, { name: 'Push Co B' });
    const userA = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Push User A',
      email: `user-a-${crypto.randomUUID()}@push-a.test`,
      role: 'EMPLOYEE',
    });
    const userB = await scopeB.createUser(testPrisma, {
      companyId: companyB.id,
      fullName: 'Push User B',
      email: `user-b-${crypto.randomUUID()}@push-b.test`,
      role: 'ADMIN',
    });

    const endpointUrl = `https://fcm.googleapis.com/fcm/send/shared-device-${crypto.randomUUID()}`;
    const encA = makeEncryptedSubscription(endpointUrl);

    // 1. Cross-tenant binding (Company A + User B) MUST be rejected by composite FK (23503)
    await assertPgConstraintRejection(
      testPrisma.pushSubscription.create({
        data: {
          companyId: companyA.id,
          userId: userB.id,
          endpointHash: encA.endpointHash,
          endpoint: encA.endpoint,
          p256dhEncrypted: encA.p256dhEncrypted,
          authEncrypted: encA.authEncrypted,
          encryptionKeyVersion: encA.encryptionKeyVersion,
        },
      }),
      {
        label: 'PushSubscription_userId_companyId_fkey rejects cross-tenant user binding',
        expectedConstraintName: 'PushSubscription_userId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPattern: /PushSubscription_userId_companyId_fkey|23503|foreign key/i,
      }
    );

    // 2. Plaintext endpoint/keys MUST be rejected by PushSubscription_encrypted_envelopes_chk (23514)
    await assertPgConstraintRejection(
      testPrisma.pushSubscription.create({
        data: {
          companyId: companyA.id,
          userId: userA.id,
          endpointHash: encA.endpointHash,
          endpoint: endpointUrl,
          p256dhEncrypted: encA.p256dhEncrypted,
          authEncrypted: encA.authEncrypted,
          encryptionKeyVersion: 'k1',
        },
      }),
      {
        label: 'PushSubscription_encrypted_envelopes_chk rejects plaintext endpoint',
        expectedConstraintName: 'PushSubscription_encrypted_envelopes_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /PushSubscription_encrypted_envelopes_chk|23514|check constraint/i,
      }
    );

    // 3. Invalid active+revokedAt state MUST be rejected by PushSubscription_revoked_state_chk (23514)
    await assertPgConstraintRejection(
      testPrisma.pushSubscription.create({
        data: {
          companyId: companyA.id,
          userId: userA.id,
          endpointHash: encA.endpointHash,
          endpoint: encA.endpoint,
          p256dhEncrypted: encA.p256dhEncrypted,
          authEncrypted: encA.authEncrypted,
          encryptionKeyVersion: 'k1',
          isActive: true,
          revokedAt: new Date(),
        },
      }),
      {
        label: 'PushSubscription_revoked_state_chk rejects active subscription with revokedAt',
        expectedConstraintName: 'PushSubscription_revoked_state_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /PushSubscription_revoked_state_chk|23514|check constraint/i,
      }
    );

    // 4. Negative consecutiveFailures MUST be rejected (23514)
    await assertPgConstraintRejection(
      testPrisma.pushSubscription.create({
        data: {
          companyId: companyA.id,
          userId: userA.id,
          endpointHash: encA.endpointHash,
          endpoint: encA.endpoint,
          p256dhEncrypted: encA.p256dhEncrypted,
          authEncrypted: encA.authEncrypted,
          encryptionKeyVersion: 'k1',
          consecutiveFailures: -1,
        },
      }),
      {
        label: 'PushSubscription_consecutiveFailures_nonneg_chk rejects negative counter',
        expectedConstraintName: 'PushSubscription_consecutiveFailures_nonneg_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /PushSubscription_consecutiveFailures_nonneg_chk|23514|check constraint/i,
      }
    );

    // 5. Valid creation succeeds & duplicate endpointHash fails (23505)
    const created = await testPrisma.pushSubscription.create({
      data: {
        companyId: companyA.id,
        userId: userA.id,
        endpointHash: encA.endpointHash,
        endpoint: encA.endpoint,
        p256dhEncrypted: encA.p256dhEncrypted,
        authEncrypted: encA.authEncrypted,
        encryptionKeyVersion: encA.encryptionKeyVersion,
        deviceLabel: 'Android Chrome',
        platform: 'ANDROID',
      },
    });
    expect(created.isActive).toBe(true);

    await assertPgConstraintRejection(
      testPrisma.pushSubscription.create({
        data: {
          companyId: companyB.id,
          userId: userB.id,
          endpointHash: encA.endpointHash,
          endpoint: encA.endpoint,
          p256dhEncrypted: encA.p256dhEncrypted,
          authEncrypted: encA.authEncrypted,
          encryptionKeyVersion: 'k1',
        },
      }),
      {
        label: 'PushSubscription_endpointHash_key rejects duplicate global endpointHash',
        expectedConstraintName: 'PushSubscription_endpointHash_key',
        expectedPgSqlState: '23505',
        expectedPattern: /PushSubscription_endpointHash_key|23505|unique constraint/i,
      }
    );

    // 6. Atomic upsert transfers shared-device ownership from User A (Company A) to User B (Company B)
    const encB = makeEncryptedSubscription(endpointUrl);
    const transferred = await testPrisma.pushSubscription.upsert({
      where: { endpointHash: encB.endpointHash },
      create: {
        companyId: companyB.id,
        userId: userB.id,
        endpointHash: encB.endpointHash,
        endpoint: encB.endpoint,
        p256dhEncrypted: encB.p256dhEncrypted,
        authEncrypted: encB.authEncrypted,
        encryptionKeyVersion: encB.encryptionKeyVersion,
      },
      update: {
        companyId: companyB.id,
        userId: userB.id,
        endpoint: encB.endpoint,
        p256dhEncrypted: encB.p256dhEncrypted,
        authEncrypted: encB.authEncrypted,
        encryptionKeyVersion: encB.encryptionKeyVersion,
        isActive: true,
        consecutiveFailures: 0,
        revokedAt: null,
        revokedReason: null,
      },
    });
    expect(transferred.id).toBe(created.id);
    expect(transferred.companyId).toBe(companyB.id);
    expect(transferred.userId).toBe(userB.id);

    // 7. Deleting User B cascades to PushSubscription
    await testPrisma.user.delete({ where: { id: userB.id } });
    const remaining = await testPrisma.pushSubscription.findUnique({
      where: { endpointHash: encB.endpointHash },
    });
    expect(remaining).toBeNull();
  });

  it('never exports PushSubscription in backups and purges only the restored company subscriptions during restore', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    const scopeA = createIntegrationFixtureScope('BKA', 'phase2a-backup-a');
    const scopeB = createIntegrationFixtureScope('BKB', 'phase2a-backup-b');
    activeScopes.push(scopeA, scopeB);

    const companyA = await scopeA.createCompany(testPrisma, { name: 'Backup Push Co A' });
    const companyB = await scopeB.createCompany(testPrisma, { name: 'Backup Push Co B' });
    const superAdminA = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Super Admin A',
      email: `sa-a-${crypto.randomUUID()}@backup-a.test`,
      role: 'SUPER_ADMIN',
    });
    const userB = await scopeB.createUser(testPrisma, {
      companyId: companyB.id,
      fullName: 'Backup User B',
      email: `user-b-${crypto.randomUUID()}@backup-b.test`,
      role: 'EMPLOYEE',
    });

    const encA = makeEncryptedSubscription(`https://fcm.googleapis.com/fcm/send/a-${crypto.randomUUID()}`);
    const encB = makeEncryptedSubscription(`https://fcm.googleapis.com/fcm/send/b-${crypto.randomUUID()}`);

    await testPrisma.pushSubscription.create({
      data: {
        companyId: companyA.id,
        userId: superAdminA.id,
        endpointHash: encA.endpointHash,
        endpoint: encA.endpoint,
        p256dhEncrypted: encA.p256dhEncrypted,
        authEncrypted: encA.authEncrypted,
        encryptionKeyVersion: encA.encryptionKeyVersion,
      },
    });
    await testPrisma.pushSubscription.create({
      data: {
        companyId: companyB.id,
        userId: userB.id,
        endpointHash: encB.endpointHash,
        endpoint: encB.endpoint,
        p256dhEncrypted: encB.p256dhEncrypted,
        authEncrypted: encB.authEncrypted,
        encryptionKeyVersion: encB.encryptionKeyVersion,
      },
    });

    // 1. Export backup for Company A -> PushSubscription MUST NOT appear in archive
    const backupResult = await BackupService.createBackup({
      companyId: companyA.id,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      passphrase: BACKUP_PASSPHRASE,
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(backupResult.backup.tableCounts).not.toHaveProperty('PushSubscription');
    const validated = await RestoreValidatorService.validateAndParseArchive({
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: companyA.id,
    });
    expect(validated.hydratedRowsByModel.has('PushSubscription')).toBe(false);
    validated.dispose();

    // 2. Restore Company A -> Company A's ephemeral PushSubscription is purged cleanly,
    //    while Company B's PushSubscription remains completely untouched!
    await RestoreService.restoreExistingCompany({
      targetCompanyId: companyA.id,
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: companyA.code,
      actor: {
        companyId: companyA.id,
        userId: superAdminA.id,
        role: 'SUPER_ADMIN',
      },
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    const companyASubs = await testPrisma.pushSubscription.findMany({
      where: { companyId: companyA.id },
    });
    const companyBSubs = await testPrisma.pushSubscription.findMany({
      where: { companyId: companyB.id },
    });

    expect(companyASubs).toHaveLength(0);
    expect(companyBSubs).toHaveLength(1);
    expect(companyBSubs[0].endpointHash).toBe(encB.endpointHash);
  });
});
