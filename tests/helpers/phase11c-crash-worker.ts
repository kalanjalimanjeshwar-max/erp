/**
 * Standalone child-process worker spawned by `tests/integration/phase11c-restore-pg.test.ts`
 * to exercise REAL `process.kill(process.pid, 'SIGKILL')` process termination at each of the
 * 4 crash-recovery boundaries during an active PostgreSQL 16 restore.
 */
import { PrismaClient } from '@prisma/client';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { RestoreService, RestoreTestHooks } from '../../src/server/services/restore.service.js';

type CrashBoundary =
  | 'BEFORE_DB_COMMIT'
  | 'AFTER_DB_COMMIT_BEFORE_PROMOTE'
  | 'MID_PROMOTION_AFTER_RECEIPTS'
  | 'AFTER_PROMOTE_BEFORE_CLEANUP';

interface WorkerPayload {
  boundary: CrashBoundary;
  testDatabaseUrl: string;
  targetCompanyId: string;
  companyCode: string;
  actorUserId: string;
  archivePath: string;
  passphrase: string;
  storageRoot: string;
  bankEncryptionKey: string;
  bankActiveKeyId: string;
}

async function main(): Promise<void> {
  const rawPayload = process.env.PHASE11C_CRASH_WORKER_PAYLOAD;
  if (!rawPayload) {
    console.error('Missing PHASE11C_CRASH_WORKER_PAYLOAD');
    process.exit(2);
  }
  const payload = JSON.parse(rawPayload) as WorkerPayload;

  process.env.NODE_ENV = 'test';
  process.env.BANK_ENCRYPTION_KEY = payload.bankEncryptionKey;
  process.env.BANK_ACTIVE_KEY_ID = payload.bankActiveKeyId;
  process.env.BANK_HISTORICAL_KEYS = '{}';
  delete process.env.DATABASE_URL;
  EncryptionService.resetKeyRingForTesting();

  const prisma = new PrismaClient({
    datasources: { db: { url: payload.testDatabaseUrl } },
  });
  await prisma.$connect();

  const hardCrash = (label: string): never => {
    // Emit deterministic marker before immediate SIGKILL termination
    process.stdout.write(`SIGKILL_BOUNDARY_HIT:${label}\n`);
    process.kill(process.pid, 'SIGKILL');
    // Unreachable
    process.exit(137);
  };

  const testHooks: RestoreTestHooks = {};
  if (payload.boundary === 'BEFORE_DB_COMMIT') {
    testHooks.onAfterJournalPreparedBeforeCommit = () => hardCrash('BEFORE_DB_COMMIT');
  } else if (payload.boundary === 'AFTER_DB_COMMIT_BEFORE_PROMOTE') {
    testHooks.onAfterDbCommitBeforeFilePromote = () => hardCrash('AFTER_DB_COMMIT_BEFORE_PROMOTE');
  } else if (payload.boundary === 'MID_PROMOTION_AFTER_RECEIPTS') {
    testHooks.onAfterFilePromoteArea = (area) => {
      if (area === 'receipts') {
        hardCrash('MID_PROMOTION_AFTER_RECEIPTS');
      }
    };
  } else if (payload.boundary === 'AFTER_PROMOTE_BEFORE_CLEANUP') {
    testHooks.onAfterAllFilesPromotedBeforeCleanup = () =>
      hardCrash('AFTER_PROMOTE_BEFORE_CLEANUP');
  }

  await RestoreService.restoreExistingCompany({
    targetCompanyId: payload.targetCompanyId,
    archivePath: payload.archivePath,
    passphrase: payload.passphrase,
    confirmReplaceExisting: true,
    confirmCompanyCode: payload.companyCode,
    actor: {
      companyId: payload.targetCompanyId,
      userId: payload.actorUserId,
      role: 'SUPER_ADMIN',
    },
    kdfParamsOverride: { N: 1024, r: 8, p: 1, keyLen: 32 },
    storageConfig: { storageRoot: payload.storageRoot },
    prismaClient: prisma,
    testHooks,
  });

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('Crash worker unexpected error:', err);
  process.exit(3);
});
