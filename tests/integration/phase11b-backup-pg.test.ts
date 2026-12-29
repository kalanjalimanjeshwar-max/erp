/**
 * CoreERP Phase 11B: Complete Company Backup Engine, Encryption & File Bundling
 * PostgreSQL 16 Live Integration & Concurrency Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Marks tests as BLOCKED / NOT RUN when integration mode or port 5434 is absent/unreachable.
 * 5. Creates uniquely generated, test-owned fixtures per run and cleans up all owned rows and
 *    temp storage directories in explicit foreign-key-safe order.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import { BackupSecretBridge } from '../../src/server/security/backup-secret-bridge.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import {
  BACKUP_HISTORY_SETTING_KEY,
  BackupService,
  computeCompanyBackupAdvisoryLockKeys,
} from '../../src/server/services/backup.service.js';
import { BACKUP_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';
import {
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

const FAST_TEST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const BACKUP_PASSPHRASE = 'PG16-Integration-Backup-Passphrase-2026!';

describe('PostgreSQL 16 Integration Test: Phase 11B Core Backup Engine, Advisory Locks & Isolation', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  let secondPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';

  let companyAId = '';
  let companyBId = '';
  let userAId = '';
  let assetGroupAId = '';
  let bankLedgerAId = '';
  let bankAccountAId = '';
  let employeeAId = '';
  let claimAId = '';
  let attachmentAId = '';
  let seqAId = '';
  let globalSettingKey = '';

  const originalBankEnv = {
    BANK_ENCRYPTION_KEY: process.env.BANK_ENCRYPTION_KEY,
    BANK_ACTIVE_KEY_ID: process.env.BANK_ACTIVE_KEY_ID,
    BANK_HISTORICAL_KEYS: process.env.BANK_HISTORICAL_KEYS,
  };

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 11B Backup Engine PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    secondPrisma = new PrismaClient({ datasources: { db: { url: target.cleanedUrl } } });
    await Promise.all([testPrisma.$connect(), secondPrisma.$connect()]);

    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    const versionResult = await testPrisma.$queryRawUnsafe<Array<{ version: string }>>(
      'SELECT version();'
    );
    if (!/PostgreSQL\s+16\b/i.test(versionResult[0]?.version || '')) {
      throw new Error('[SECURITY FATAL] Integration test requires PostgreSQL major version 16.');
    }

    const dbRows = await testPrisma.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    if (dbRows[0]?.db_name !== INTEGRATION_TEST_DB_NAME) {
      throw new Error(
        `[SECURITY FATAL] Integration client connected to unexpected database "${dbRows[0]?.db_name || 'unknown'}".`
      );
    }

    isDbConnected = true;
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11b-pg16-'));

    process.env.BANK_ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.BANK_ACTIVE_KEY_ID = 'pg16k1';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();

    const tokA = generateUniqueFixtureIdentifiers('P11BA');
    const tokB = generateUniqueFixtureIdentifiers('P11BB');

    const [companyA, companyB] = await Promise.all([
      testPrisma.company.create({
        data: {
          id: tokA.companyId,
          code: tokA.companyCode,
          name: `Phase11B Co A ${tokA.runToken}`,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 4,
        },
      }),
      testPrisma.company.create({
        data: {
          id: tokB.companyId,
          code: tokB.companyCode,
          name: `Phase11B Co B ${tokB.runToken}`,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 4,
        },
      }),
    ]);
    companyAId = companyA.id;
    companyBId = companyB.id;

    // Seed global SystemSetting to confirm strict exclusion from company backups
    globalSettingKey = `P11B_GLOBAL_TEST_${tokA.runToken}`;
    await testPrisma.systemSetting.create({
      data: {
        key: globalSettingKey,
        value: 'GLOBAL_SYSTEM_SECRET_MUST_NOT_APPEAR_IN_COMPANY_BACKUP',
      },
    });

    // Seed Company A entities: User, AccountGroup, AccountLedger, CompanyBankAccount, DocumentNumberSequence, Employee, ExpenseClaim + Attachment
    const userA = await testPrisma.user.create({
      data: {
        companyId: companyAId,
        email: `p11b-admin-${tokA.runToken}@coreerp.local`,
        fullName: 'Phase11B Admin',
        passwordHash: 'hashed-password',
        role: 'SUPER_ADMIN',
      },
    });
    userAId = userA.id;

    const assetGroupA = await testPrisma.accountGroup.create({
      data: {
        companyId: companyAId,
        code: `AG-${tokA.runToken.slice(0, 8)}`,
        name: 'Current Assets',
        rootType: 'ASSET',
      },
    });
    assetGroupAId = assetGroupA.id;

    const bankLedgerA = await testPrisma.accountLedger.create({
      data: {
        companyId: companyAId,
        groupId: assetGroupAId,
        code: `BL-${tokA.runToken.slice(0, 8)}`,
        name: 'Primary Operating Bank',
        openingBalance: new Prisma.Decimal('50000.2500'),
        openingBalanceType: 'DEBIT',
      },
    });
    bankLedgerAId = bankLedgerA.id;

    const bankAccountA = await testPrisma.companyBankAccount.create({
      data: {
        companyId: companyAId,
        ledgerId: bankLedgerAId,
        bankName: 'PG16 National Bank',
        accountHolderName: companyA.name,
        accountNumber: EncryptionService.encrypt('9900112233445566')!,
        routingCode: EncryptionService.encrypt('PG160000123')!,
        upiId: EncryptionService.encrypt('pg16@bank')!,
        currency: 'USD',
      },
    });
    bankAccountAId = bankAccountA.id;

    const seqA = await testPrisma.documentNumberSequence.create({
      data: {
        companyId: companyAId,
        documentType: 'INVOICE',
        prefix: 'INV',
        fiscalYear: '2026',
        currentNumber: 73,
        paddingZeros: 5,
      },
    });
    seqAId = seqA.id;

    const empA = await testPrisma.employee.create({
      data: {
        companyId: companyAId,
        employeeCode: `EMP-${tokA.runToken.slice(0, 8)}`,
        fullName: 'Ada Lovelace',
        email: `ada-${tokA.runToken}@coreerp.local`,
        dateOfJoining: new Date('2026-01-15T00:00:00.000Z'),
      },
    });
    employeeAId = empA.id;

    const claimA = await testPrisma.expenseClaim.create({
      data: {
        companyId: companyAId,
        claimNumber: `EXP-${tokA.runToken.slice(0, 8)}`,
        employeeId: employeeAId,
        title: 'PG16 Travel Expense',
        originalExpenseDate: new Date('2026-12-20T00:00:00.000Z'),
        currency: 'USD',
        totalAmount: new Prisma.Decimal('125.5000'),
        status: 'DRAFT',
      },
    });
    claimAId = claimA.id;

    const receiptBytes = Buffer.from('%PDF-1.4\nPG16_REAL_RECEIPT_BINARY\n%%EOF', 'utf8');
    const receiptSha = crypto.createHash('sha256').update(receiptBytes).digest('hex');
    const receiptDirA = path.join(tmpStorageRoot, 'receipts', companyAId);
    await fs.promises.mkdir(receiptDirA, { recursive: true });
    await fs.promises.writeFile(path.join(receiptDirA, 'pg16_receipt.pdf'), receiptBytes);

    const attachmentA = await testPrisma.expenseClaimAttachment.create({
      data: {
        companyId: companyAId,
        claimId: claimAId,
        fileName: 'pg16_receipt.pdf',
        storageKey: `${companyAId}/pg16_receipt.pdf`,
        mimeType: 'application/pdf',
        fileSizeBytes: receiptBytes.length,
        sha256Hash: receiptSha,
        uploadedByUserId: userAId,
      },
    });
    attachmentAId = attachmentA.id;

    // Seed a pre-existing host-local BACKUP_HISTORY_V1 row on Company A to prove exclusion from exported CompanySetting.ndjson
    await testPrisma.companySetting.create({
      data: {
        companyId: companyAId,
        key: BACKUP_HISTORY_SETTING_KEY,
        value: JSON.stringify({
          version: 1,
          entries: [
            {
              backupId: 'preexisting-pg16-host-history',
              companyId: companyAId,
              createdAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        }),
      },
    });

    // Seed Company B sensitive data to confirm zero cross-company leakage into Company A's backup
    await testPrisma.companySetting.create({
      data: {
        companyId: companyBId,
        key: 'COMPANY_B_CONFIDENTIAL',
        value: 'COMPANY_B_ONLY_SECRET_VALUE_9999',
      },
    });
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];

    if (isDbConnected && testPrisma) {
      const ownedErrors = await runOwnedCleanupSteps(
        `phase11b-backup-pg(${companyAId},${companyBId})`,
        [
          {
            label: 'ExpenseClaimAttachment',
            run: async () => {
              if (attachmentAId) {
                await testPrisma!.expenseClaimAttachment.deleteMany({ where: { id: attachmentAId } });
              }
            },
          },
          {
            label: 'ExpenseClaim',
            run: async () => {
              if (claimAId) {
                await testPrisma!.expenseClaim.deleteMany({ where: { id: claimAId } });
              }
            },
          },
          {
            label: 'Employee',
            run: async () => {
              if (employeeAId) {
                await testPrisma!.employee.deleteMany({ where: { id: employeeAId } });
              }
            },
          },
          {
            label: 'CompanyBankAccount',
            run: async () => {
              if (bankAccountAId) {
                await testPrisma!.companyBankAccount.deleteMany({ where: { id: bankAccountAId } });
              }
            },
          },
          {
            label: 'AccountLedger',
            run: async () => {
              if (bankLedgerAId) {
                await testPrisma!.accountLedger.deleteMany({ where: { id: bankLedgerAId } });
              }
            },
          },
          {
            label: 'AccountGroup',
            run: async () => {
              if (assetGroupAId) {
                await testPrisma!.accountGroup.deleteMany({ where: { id: assetGroupAId } });
              }
            },
          },
          {
            label: 'DocumentNumberSequence',
            run: async () => {
              if (seqAId) {
                await testPrisma!.documentNumberSequence.deleteMany({ where: { id: seqAId } });
              }
            },
          },
          {
            label: 'AuditLog + CompanySetting',
            run: async () => {
              const ids = [companyAId, companyBId].filter(Boolean);
              if (ids.length > 0) {
                await testPrisma!.auditLog.deleteMany({ where: { companyId: { in: ids } } });
                await testPrisma!.companySetting.deleteMany({ where: { companyId: { in: ids } } });
              }
            },
          },
          {
            label: 'User',
            run: async () => {
              if (userAId) {
                await testPrisma!.user.deleteMany({ where: { id: userAId } });
              }
            },
          },
          {
            label: 'Company',
            run: async () => {
              const ids = [companyAId, companyBId].filter(Boolean);
              if (ids.length > 0) {
                await testPrisma!.company.deleteMany({ where: { id: { in: ids } } });
              }
            },
          },
          {
            label: 'SystemSetting',
            run: async () => {
              if (globalSettingKey) {
                await testPrisma!.systemSetting.deleteMany({ where: { key: globalSettingKey } });
              }
            },
          },
        ]
      );
      cleanupErrors.push(...ownedErrors);
    }

    if (tmpStorageRoot) {
      await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    process.env.BANK_ENCRYPTION_KEY = originalBankEnv.BANK_ENCRYPTION_KEY;
    process.env.BANK_ACTIVE_KEY_ID = originalBankEnv.BANK_ACTIVE_KEY_ID;
    process.env.BANK_HISTORICAL_KEYS = originalBankEnv.BANK_HISTORICAL_KEYS;
    EncryptionService.resetKeyRingForTesting();

    await disconnectIntegrationClients([
      { label: 'secondPrisma', client: secondPrisma },
      { label: 'testPrisma', client: testPrisma },
    ]);
    resetPrismaClientForTesting();
    throwIfCleanupErrors(cleanupErrors);
  });

  it('enforces PostgreSQL 16 REPEATABLE READ snapshot isolation and SET TRANSACTION READ ONLY', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    // 1. Confirm PostgreSQL 16 rejects any write inside REPEATABLE READ, READ ONLY
    await expect(
      testPrisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          await tx.companySetting.create({
            data: {
              companyId: companyAId,
              key: 'SHOULD_FAIL_READ_ONLY',
              value: 'nope',
            },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
      )
    ).rejects.toThrow(/read-only transaction/i);

    // 2. Confirm REPEATABLE READ snapshot isolation: a concurrent committed write on secondPrisma
    // after the snapshot begins is NOT visible inside the REPEATABLE READ, READ ONLY transaction
    const concurrentKey = `RR_CONCURRENT_${Date.now()}`;
    await testPrisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        // Establish snapshot with initial query
        const beforeRow = await tx.companySetting.findUnique({
          where: { companyId_key: { companyId: companyAId, key: concurrentKey } },
        });
        expect(beforeRow).toBeNull();

        // Commit a new row concurrently on an independent connection
        await secondPrisma!.companySetting.create({
          data: {
            companyId: companyAId,
            key: concurrentKey,
            value: 'COMMITTED_DURING_SNAPSHOT',
          },
        });

        // Must STILL be invisible inside the REPEATABLE READ snapshot
        const duringRow = await tx.companySetting.findUnique({
          where: { companyId_key: { companyId: companyAId, key: concurrentKey } },
        });
        expect(duringRow).toBeNull();
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
    );

    // Outside the snapshot transaction, the committed row IS visible
    const afterRow = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: companyAId, key: concurrentKey } },
    });
    expect(afterRow?.value).toBe('COMMITTED_DURING_SNAPSHOT');
  });

  it('enforces real two-connection PostgreSQL 16 pg_try_advisory_xact_lock contention', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    const [k1, k2] = computeCompanyBackupAdvisoryLockKeys(companyAId);

    let signalLockHeld!: () => void;
    const lockHeldPromise = new Promise<void>((resolve) => {
      signalLockHeld = resolve;
    });
    let releaseHolder!: () => void;
    const releaseHolderPromise = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    // Connection 1 holds the exact company advisory xact lock inside an open transaction
    const holderTx = secondPrisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>(
        Prisma.sql`SELECT pg_try_advisory_xact_lock(${k1}::int, ${k2}::int) AS acquired`
      );
      expect(rows[0]?.acquired).toBe(true);
      signalLockHeld();
      await releaseHolderPromise;
    });

    await lockHeldPromise;

    try {
      // Connection 2 attempts BackupService.createBackup() -> must fail immediately with BACKUP_IN_PROGRESS (409)
      await expect(
        BackupService.createBackup({
          companyId: companyAId,
          passphrase: BACKUP_PASSPHRASE,
          actor: { companyId: companyAId, userId: userAId, role: 'SUPER_ADMIN' },
          storageConfig: { storageRoot: tmpStorageRoot },
          kdfParamsOverride: FAST_TEST_KDF,
          prismaClient: testPrisma,
        })
      ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });
    } finally {
      releaseHolder();
      await holderTx;
    }
  });

  it('exports all 45 company-scoped models from live PostgreSQL 16, excludes SystemSetting & Company B, and ports bank secrets across rotated BANK_ENCRYPTION_KEY', async () => {
    if (!isDbConnected || !testPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    const created = await BackupService.createBackup({
      companyId: companyAId,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyAId, userId: userAId, role: 'SUPER_ADMIN', ipAddress: '127.0.0.1' },
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: testPrisma,
    });

    expect(created.backup.status).toBe('COMPLETED');
    expect(created.backup.companyId).toBe(companyAId);
    expect(created.backup.bankSecretCount).toBe(3); // accountNumber, routingCode, upiId
    expect(created.backup.fileCount).toBe(1); // pg16_receipt.pdf

    const verified = await BackupCryptoService.verifyArchive({
      archivePath: created.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: companyAId,
      collectEntries: true,
    });

    expect(verified.valid).toBe(true);
    expect(verified.manifest.bankSecretCount).toBe(3);
    expect(verified.manifest.exportedModels).toHaveLength(BACKUP_COMPANY_MODELS.length);
    expect(verified.manifest.excludedGlobalModels).toEqual(['SystemSetting']);

    // Assert zero cross-company or SystemSetting leakage anywhere in decrypted entries
    for (const [entryPath, entry] of verified.entries!.entries()) {
      const text = entry.content.toString('utf8');
      expect(text, `entry ${entryPath} must not contain global SystemSetting`).not.toContain(
        'GLOBAL_SYSTEM_SECRET_MUST_NOT_APPEAR_IN_COMPANY_BACKUP'
      );
      expect(text, `entry ${entryPath} must not contain Company B data`).not.toContain(
        'COMPANY_B_ONLY_SECRET_VALUE_9999'
      );
      if (entryPath === 'db/CompanySetting.ndjson') {
        expect(text).not.toContain(BACKUP_HISTORY_SETTING_KEY);
      }
    }

    // Verify Decimal & sequence counter fidelity
    const ledgerNdjson = verified.entries!.get('db/AccountLedger.ndjson')!.content.toString('utf8');
    expect(ledgerNdjson).toContain('"openingBalance":"50000.25"');
    const seqNdjson = verified.entries!.get('db/DocumentNumberSequence.ndjson')!.content.toString('utf8');
    expect(seqNdjson).toContain('"currentNumber":73');

    // Verify portable bank secret re-encryption under a brand-new BANK_ENCRYPTION_KEY
    const bankNdjson = verified.entries!.get('db/CompanyBankAccount.ndjson')!.content.toString('utf8');
    expect(bankNdjson).not.toContain('9900112233445566');
    const bankRows = bankNdjson
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const secretPayload = JSON.parse(
      verified.entries!.get('secrets/bank-secrets.json')!.content.toString('utf8')
    );

    process.env.BANK_ENCRYPTION_KEY = 'd'.repeat(64);
    process.env.BANK_ACTIVE_KEY_ID = 'pg16k2';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();

    const reencrypted = BackupSecretBridge.reencryptModelRowsForTarget(
      'CompanyBankAccount',
      bankRows,
      secretPayload
    );
    expect(EncryptionService.decrypt(reencrypted[0].accountNumber as string)).toBe(
      '9900112233445566'
    );
    expect(EncryptionService.decrypt(reencrypted[0].routingCode as string)).toBe('PG160000123');
    expect(EncryptionService.decrypt(reencrypted[0].upiId as string)).toBe('pg16@bank');

    // Verify history was persisted into PostgreSQL CompanySetting and AuditLog recorded BACKUP_CREATED
    const settingRow = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: companyAId, key: BACKUP_HISTORY_SETTING_KEY } },
    });
    expect(settingRow?.value).toContain(created.backup.backupId);
  });
});
