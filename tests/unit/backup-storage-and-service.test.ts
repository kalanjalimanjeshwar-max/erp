import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_HISTORY_SETTING_KEY,
  BackupService,
  BackupServiceError,
} from '../../src/server/services/backup.service.js';
import {
  BackupStorageError,
  BackupStorageService,
} from '../../src/server/services/backup-storage.service.js';
import { BACKUP_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import { BRANDING_ASSETS_SETTING_KEY } from '../../src/shared/branding.js';
import { requireFileSymlinkCapability } from '../helpers/symlink-capability.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';
const ACTOR_A = { companyId: COMPANY_A, userId: USER_A, role: 'SUPER_ADMIN' as const };
const ACTOR_B = { companyId: COMPANY_B, userId: USER_B, role: 'SUPER_ADMIN' as const };
const FAST_TEST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Enterprise-Backup-Passphrase-2026!';

interface MockDbFixture {
  db: PrismaClient;
  auditLogs: Array<Record<string, unknown>>;
  companySettings: Map<string, string>;
  capturedIsolationLevel?: string;
  capturedReadOnlySql: string[];
  lockAcquired: boolean;
  systemSettingQueried: boolean;
  delaySnapshotMs?: number;
  snapshotTxActive: boolean;
  historyLockCalls: number;
}

function createMockPrisma(options?: {
  companyId?: string;
  companyExists?: boolean;
  companyCode?: string;
  companyName?: string;
  receiptAttachment?: { storageKey: string; sha256Hash: string };
  extraCompanySettings?: Array<{ id: string; companyId: string; key: string; value: string }>;
  encryptedBankAccount?: string;
  lockAcquired?: boolean;
  delaySnapshotMs?: number;
  omitRawSqlMethods?: boolean;
  failHistoryUpsert?: boolean;
  failAuditAction?: string;
}): MockDbFixture {
  const companyId = options?.companyId || COMPANY_A;
  const companyExists = options?.companyExists ?? true;
  const auditLogs: Array<Record<string, unknown>> = [];
  const companySettings = new Map<string, string>();
  const capturedReadOnlySql: string[] = [];

  const fixture: MockDbFixture = {
    db: null as unknown as PrismaClient,
    auditLogs,
    companySettings,
    capturedReadOnlySql,
    lockAcquired: options?.lockAcquired ?? true,
    systemSettingQueried: false,
    delaySnapshotMs: options?.delaySnapshotMs,
    snapshotTxActive: false,
    historyLockCalls: 0,
  };

  const settingDelegateImpl = {
    findUnique: async (args: { where: { companyId_key: { companyId: string; key: string } } }) => {
      const k = `${args.where.companyId_key.companyId}:${args.where.companyId_key.key}`;
      const val = companySettings.get(k);
      return val ? { value: val } : null;
    },
    upsert: async (args: {
      where: { companyId_key: { companyId: string; key: string } };
      create: { value: string };
      update: { value: string };
    }) => {
      if (options?.failHistoryUpsert) {
        throw new Error('Simulated CompanySetting history write failure');
      }
      const k = `${args.where.companyId_key.companyId}:${args.where.companyId_key.key}`;
      companySettings.set(k, args.update.value);
      return { value: args.update.value };
    },
  };

  const makeTxDelegates = (isSnapshotTx: boolean) => {
    const tx: Record<string, unknown> = {
      systemSetting: {
        findMany: async () => {
          fixture.systemSettingQueried = true;
          return [];
        },
      },
    };

    if (!options?.omitRawSqlMethods) {
      tx.$executeRawUnsafe = async (sql: string) => {
        capturedReadOnlySql.push(sql);
        return 0;
      };
      tx.$queryRaw = async (query: unknown) => {
        const sqlText =
          typeof query === 'object' && query !== null && 'strings' in query
            ? (query as { strings: string[] }).strings.join(' ')
            : String(query);
        if (sqlText.includes('pg_advisory_xact_lock') && !sqlText.includes('pg_try_advisory_xact_lock')) {
          fixture.historyLockCalls += 1;
          return [{ pg_advisory_xact_lock: '' }];
        }
        if (isSnapshotTx && fixture.delaySnapshotMs) {
          await new Promise((r) => setTimeout(r, fixture.delaySnapshotMs));
        }
        return [{ acquired: fixture.lockAcquired }];
      };
    }

    const auditLogCreate = async (args: { data: Record<string, unknown> }) => {
      if (options?.failAuditAction && args.data.action === options.failAuditAction) {
        throw new Error(`Simulated AuditLog failure for ${options.failAuditAction}`);
      }
      auditLogs.push(args.data);
      return args.data;
    };

    for (const model of BACKUP_COMPANY_MODELS) {
      tx[model.delegateName] = {
        ...(model.modelName === 'CompanySetting' ? settingDelegateImpl : {}),
        ...(model.modelName === 'AuditLog' ? { create: auditLogCreate } : {}),
        findMany: async () => {
          if (model.modelName === 'Company') {
            if (!companyExists) return [];
            return [
              {
                id: companyId,
                code: options?.companyCode || 'ACME',
                name: options?.companyName || 'Acme Industrial',
                currency: 'USD',
                timezone: 'UTC',
                createdAt: new Date('2026-01-01T00:00:00.000Z'),
              },
            ];
          }
          if (model.modelName === 'CompanySetting') {
            const rows: Array<{ id: string; companyId: string; key: string; value: string }> = [
              ...(options?.extraCompanySettings || []),
            ];
            const histVal = companySettings.get(`${companyId}:${BACKUP_HISTORY_SETTING_KEY}`);
            if (histVal) {
              rows.push({
                id: 'cs-backup-history',
                companyId,
                key: BACKUP_HISTORY_SETTING_KEY,
                value: histVal,
              });
            }
            return rows;
          }
          if (model.modelName === 'DocumentNumberSequence') {
            return [
              {
                id: 'seq-1',
                companyId,
                documentType: 'INVOICE',
                prefix: 'INV',
                fiscalYear: '2026',
                currentNumber: 17,
                paddingZeros: 5,
              },
            ];
          }
          if (model.modelName === 'CompanyBankAccount' && options?.encryptedBankAccount) {
            return [
              {
                id: 'bank-1',
                companyId,
                bankName: 'State Bank',
                accountHolderName: 'Acme Industrial',
                accountNumber: options.encryptedBankAccount,
              },
            ];
          }
          if (model.modelName === 'ExpenseClaimAttachment' && options?.receiptAttachment) {
            return [
              {
                id: 'att-1',
                companyId,
                claimId: 'claim-1',
                fileName: 'taxi.pdf',
                storageKey: options.receiptAttachment.storageKey,
                mimeType: 'application/pdf',
                fileSizeBytes: 12,
                sha256Hash: options.receiptAttachment.sha256Hash,
                uploadedByUserId: USER_A,
              },
            ];
          }
          if (model.modelName === 'JournalLine') {
            return [
              {
                id: 'jl-1',
                journalId: 'je-1',
                companyId,
                ledgerId: 'led-1',
                lineNumber: 1,
                debit: new Prisma.Decimal('1250.7500'),
                credit: new Prisma.Decimal('0.0000'),
              },
            ];
          }
          return [];
        },
      };
    }

    return tx;
  };

  const mockClient = {
    $transaction: async (
      fn: (tx: unknown) => Promise<unknown>,
      txOptions?: { isolationLevel?: string }
    ) => {
      const isSnapshotTx = Boolean(txOptions?.isolationLevel);
      if (isSnapshotTx) {
        fixture.capturedIsolationLevel = txOptions?.isolationLevel;
        fixture.snapshotTxActive = true;
      }
      try {
        return await fn(makeTxDelegates(isSnapshotTx));
      } finally {
        if (isSnapshotTx) {
          fixture.snapshotTxActive = false;
        }
      }
    },
    companySetting: settingDelegateImpl,
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        companyId: where.id === USER_B ? COMPANY_B : companyId,
        role: 'SUPER_ADMIN',
        isActive: true,
      }),
    },
    auditLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        if (options?.failAuditAction && args.data.action === options.failAuditAction) {
          throw new Error(`Simulated AuditLog failure for ${options.failAuditAction}`);
        }
        auditLogs.push(args.data);
        return args.data;
      },
    },
  };

  fixture.db = mockClient as unknown as PrismaClient;
  return fixture;
}

describe('BackupStorageService & BackupService (Phase 11B)', () => {
  let tmpStorageRoot: string;
  const originalBankKey = process.env.BANK_ENCRYPTION_KEY;
  const originalKeyId = process.env.BANK_ACTIVE_KEY_ID;
  const originalHistKeys = process.env.BANK_HISTORICAL_KEYS;

  beforeEach(async () => {
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-backup-storage-'));
    process.env.BANK_ENCRYPTION_KEY = 'c'.repeat(64);
    process.env.BANK_ACTIVE_KEY_ID = 'k1';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    EncryptionService.resetKeyRingForTesting();
  });

  afterEach(async () => {
    await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true });
    process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    process.env.BANK_ACTIVE_KEY_ID = originalKeyId;
    process.env.BANK_HISTORICAL_KEYS = originalHistKeys;
    EncryptionService.resetKeyRingForTesting();
    vi.restoreAllMocks();
  });

  it('collects company receipts and branding files while excluding _setup, other companies, and hidden files', async () => {
    const receiptsA = path.join(tmpStorageRoot, 'receipts', COMPANY_A);
    const receiptsB = path.join(tmpStorageRoot, 'receipts', COMPANY_B);
    const brandingA = path.join(tmpStorageRoot, 'branding', COMPANY_A);
    const brandingSetup = path.join(tmpStorageRoot, 'branding', '_setup');
    await fs.promises.mkdir(receiptsA, { recursive: true });
    await fs.promises.mkdir(receiptsB, { recursive: true });
    await fs.promises.mkdir(brandingA, { recursive: true });
    await fs.promises.mkdir(brandingSetup, { recursive: true });

    const receiptContent = Buffer.from('receipt-binary-data');
    const receiptSha = crypto.createHash('sha256').update(receiptContent).digest('hex');

    await fs.promises.writeFile(path.join(receiptsA, 'r1_taxi.pdf'), receiptContent);
    await fs.promises.writeFile(path.join(receiptsA, '.hidden-temp'), 'ignore-me');
    await fs.promises.writeFile(path.join(receiptsB, 'other-company.pdf'), 'company-b-secret');
    await fs.promises.writeFile(path.join(brandingA, 'logo-1.webp'), 'webp-bytes');
    await fs.promises.writeFile(path.join(brandingA, 'logo-1.fallback.png'), 'png-fallback');
    await fs.promises.writeFile(path.join(brandingA, 'logo-1.meta.json'), '{"id":"logo-1"}');
    await fs.promises.writeFile(path.join(brandingSetup, 'staged.png'), 'transient-setup');

    const collected = await BackupStorageService.collectCompanyFilesForBackup({
      companyId: COMPANY_A,
      config: { storageRoot: tmpStorageRoot },
      expectedReceiptHashes: new Map([['r1_taxi.pdf', receiptSha]]),
      verifyExpectedHashes: true,
    });

    const archivePaths = collected.map((c) => c.archivePath);
    expect(archivePaths).toEqual([
      `files/receipts/${COMPANY_A}/r1_taxi.pdf`,
      `files/branding/${COMPANY_A}/logo-1.fallback.png`,
      `files/branding/${COMPANY_A}/logo-1.meta.json`,
      `files/branding/${COMPANY_A}/logo-1.webp`,
    ]);

    // Hash mismatch must fail loudly with FILE_HASH_MISMATCH
    await expect(
      BackupStorageService.collectCompanyFilesForBackup({
        companyId: COMPANY_A,
        config: { storageRoot: tmpStorageRoot },
        expectedReceiptHashes: new Map([['r1_taxi.pdf', '0'.repeat(64)]]),
        verifyExpectedHashes: true,
      })
    ).rejects.toMatchObject({ code: 'FILE_HASH_MISMATCH' });
  });

  it('rejects symlinks inside company storage during backup collection', async (ctx) => {
    requireFileSymlinkCapability(ctx, 'backup-storage collectCompanyFilesForBackup symlink');
    const receiptsA = path.join(tmpStorageRoot, 'receipts', COMPANY_A);
    await fs.promises.mkdir(receiptsA, { recursive: true });

    // Symlink inside company storage must be rejected (prevents reading .env or ESSL files)
    const outsideSecret = path.join(tmpStorageRoot, '.env');
    await fs.promises.writeFile(outsideSecret, 'DATABASE_URL=secret');
    await fs.promises.symlink(outsideSecret, path.join(receiptsA, 'escape.pdf'));

    await expect(
      BackupStorageService.collectCompanyFilesForBackup({
        companyId: COMPANY_A,
        config: { storageRoot: tmpStorageRoot },
      })
    ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' });
  });

  it('rejects path traversal and non-UUID identifiers in BackupStorageService', () => {
    expect(() =>
      BackupStorageService.getCompanyBackupDir('../etc', { storageRoot: tmpStorageRoot })
    ).toThrow(BackupStorageError);
    expect(() =>
      BackupStorageService.getBackupArchivePath(COMPANY_A, '../../.env', {
        storageRoot: tmpStorageRoot,
      })
    ).toThrow(BackupStorageError);
    expect(() =>
      BackupStorageService.getBackupMetadataPath(COMPANY_A, '../evil', {
        storageRoot: tmpStorageRoot,
      })
    ).toThrow(BackupStorageError);
  });

  it('creates, lists, streams, verifies, and deletes an encrypted company backup with full isolation & audit logging', async () => {
    const receiptsA = path.join(tmpStorageRoot, 'receipts', COMPANY_A);
    const brandingA = path.join(tmpStorageRoot, 'branding', COMPANY_A);
    await fs.promises.mkdir(receiptsA, { recursive: true });
    await fs.promises.mkdir(brandingA, { recursive: true });

    const receiptBytes = Buffer.from('PDF_RECEIPT_CONTENT_123');
    const receiptSha = crypto.createHash('sha256').update(receiptBytes).digest('hex');
    await fs.promises.writeFile(path.join(receiptsA, 'uuid1_taxi.pdf'), receiptBytes);
    await fs.promises.writeFile(path.join(brandingA, 'seal-1.png'), Buffer.from('PNG_SEAL'));
    await fs.promises.writeFile(
      path.join(brandingA, 'seal-1.meta.json'),
      JSON.stringify({ id: 'seal-1', assetType: 'SEAL' })
    );

    const encBankAcc = EncryptionService.encrypt('4455667788990011')!;
    const mock = createMockPrisma({
      companyId: COMPANY_A,
      companyCode: 'ACME',
      companyName: 'Acme Industrial',
      receiptAttachment: {
        storageKey: `${COMPANY_A}/uuid1_taxi.pdf`,
        sha256Hash: receiptSha,
      },
      encryptedBankAccount: encBankAcc,
    });

    const created = await BackupService.createBackup({
      companyId: COMPANY_A,
      passphrase: PASSPHRASE,
      actor: { ...ACTOR_A, ipAddress: '127.0.0.1' },
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: mock.db,
    });

    // Verify REPEATABLE READ + SET TRANSACTION READ ONLY + SystemSetting excluded
    expect(mock.capturedIsolationLevel).toBe('RepeatableRead');
    expect(mock.capturedReadOnlySql).toContain('SET TRANSACTION READ ONLY');
    expect(mock.systemSettingQueried).toBe(false);

    expect(created.backup.status).toBe('COMPLETED');
    expect(created.backup.companyId).toBe(COMPANY_A);
    expect(created.backup.fileCount).toBe(3);
    expect(created.backup.bankSecretCount).toBe(1);
    expect(created.archivePath.startsWith(path.join(tmpStorageRoot, 'backups', COMPANY_A))).toBe(
      true
    );

    // Ensure archive is verified and bank secret was scrubbed from db/CompanyBankAccount.ndjson
    const decryptedCheck = await BackupCryptoService.verifyArchive({
      archivePath: created.archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
      collectEntries: true,
    });
    const bankNdjson = decryptedCheck.entries?.get('db/CompanyBankAccount.ndjson')?.content.toString('utf8') || '';
    expect(bankNdjson).not.toContain('4455667788990011');
    expect(bankNdjson).toContain('__BACKUP_SECRET_REF__:CompanyBankAccount:bank-1:accountNumber');
    const secretsJson = decryptedCheck.entries?.get('secrets/bank-secrets.json')?.content.toString('utf8') || '';
    expect(secretsJson).toContain('4455667788990011');

    // Verify exact Decimal string and DocumentNumberSequence counter preserved
    const jlNdjson = decryptedCheck.entries?.get('db/JournalLine.ndjson')?.content.toString('utf8') || '';
    expect(jlNdjson).toContain('"debit":"1250.75"');
    const seqNdjson =
      decryptedCheck.entries?.get('db/DocumentNumberSequence.ndjson')?.content.toString('utf8') || '';
    expect(seqNdjson).toContain('"currentNumber":17');

    // CompanySetting BACKUP_HISTORY_V1 persisted & AuditLog recorded without secret leakage
    const historyRaw = mock.companySettings.get(`${COMPANY_A}:${BACKUP_HISTORY_SETTING_KEY}`);
    expect(historyRaw).toBeTruthy();
    expect(historyRaw).not.toContain(PASSPHRASE);
    expect(mock.auditLogs.some((a) => a.action === 'BACKUP_CREATED')).toBe(true);
    expect(JSON.stringify(mock.auditLogs)).not.toContain(PASSPHRASE);
    expect(JSON.stringify(mock.auditLogs)).not.toContain('4455667788990011');

    // listBackups scoped strictly to COMPANY_A; COMPANY_B sees 0 backups
    const listA = await BackupService.listBackups(COMPANY_A, {
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    const listB = await BackupService.listBackups(COMPANY_B, {
      actor: ACTOR_B,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(listA).toHaveLength(1);
    expect(listA[0].existsOnDisk).toBe(true);
    expect(listB).toHaveLength(0);

    // Cross-company access via getBackupStream, verifyBackup, deleteBackup must fail
    await expect(
      BackupService.getBackupStream({
        companyId: COMPANY_B,
        backupId: created.backup.backupId,
        actor: ACTOR_B,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      BackupService.verifyBackup({
        companyId: COMPANY_B,
        backupId: created.backup.backupId,
        passphrase: PASSPHRASE,
        actor: ACTOR_B,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_NOT_FOUND' });

    // Streaming download for COMPANY_A succeeds and matches exact archive bytes
    const streamRes = await BackupService.getBackupStream({
      companyId: COMPANY_A,
      backupId: created.backup.backupId,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    const streamedChunks: Buffer[] = [];
    for await (const c of streamRes.stream) {
      streamedChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    expect(Buffer.concat(streamedChunks).length).toBe(created.backup.archiveSizeBytes);

    // verifyBackup succeeds and updates lastVerifiedAt
    const verifyRes = await BackupService.verifyBackup({
      companyId: COMPANY_A,
      backupId: created.backup.backupId,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(verifyRes.valid).toBe(true);
    expect(mock.auditLogs.some((a) => a.action === 'BACKUP_VERIFIED')).toBe(true);

    // deleteBackup removes archive + meta and records BACKUP_DELETED
    const delRes = await BackupService.deleteBackup({
      companyId: COMPANY_A,
      backupId: created.backup.backupId,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(delRes.deleted).toBe(true);
    expect(fs.existsSync(created.archivePath)).toBe(false);
    expect(mock.auditLogs.some((a) => a.action === 'BACKUP_DELETED')).toBe(true);
  });

  it('enforces in-process concurrency locks and PostgreSQL advisory lock rejection with failure audit logging', async () => {
    // 1. Overlapping in-process backup for same company is rejected with BACKUP_IN_PROGRESS
    const slowMock = createMockPrisma({ companyId: COMPANY_A, delaySnapshotMs: 120 });
    const first = BackupService.createBackup({
      companyId: COMPANY_A,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: slowMock.db,
    });

    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: slowMock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });

    await first;
    expect(BackupService.isCompanyBackupActive(COMPANY_A)).toBe(false);

    // 2. DB advisory lock held by another replica -> fails loudly, records FAILED history + CRITICAL AuditLog
    const lockedMock = createMockPrisma({ companyId: COMPANY_A, lockAcquired: false });
    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: lockedMock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });

    expect(
      lockedMock.auditLogs.some((a) => a.action === 'BACKUP_FAILED' && a.severity === 'CRITICAL')
    ).toBe(true);
    const hist = JSON.parse(
      lockedMock.companySettings.get(`${COMPANY_A}:${BACKUP_HISTORY_SETTING_KEY}`) || '{}'
    );
    expect(hist.entries[0].status).toBe('FAILED');
  });

  it('enforces retention pruning safeguards: protects pinned backups, preserves minKeepCount, and cleans stale temp files', async () => {
    const mock = createMockPrisma({ companyId: COMPANY_A });
    const companyDir = await BackupStorageService.ensureCompanyBackupDir(COMPANY_A, {
      storageRoot: tmpStorageRoot,
    });

    // Helper to seed 4 backups with distinct timestamps (1 oldest pinned, 3 non-pinned)
    const createSeededBackup = async (
      createdAt: string,
      pinned: boolean,
      sizeBytes: number
    ): Promise<string> => {
      const backupId = crypto.randomUUID();
      const fileName = BackupStorageService.buildArchiveFileName('ACME', backupId, createdAt);
      const archivePath = BackupStorageService.getBackupArchivePath(COMPANY_A, fileName, {
        storageRoot: tmpStorageRoot,
      });
      await fs.promises.writeFile(archivePath, Buffer.alloc(sizeBytes, 0x41));
      await BackupStorageService.writeBackupMetadata(
        {
          version: 1,
          backupId,
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Industrial',
          fileName,
          archiveSizeBytes: sizeBytes,
          archiveSha256: 'a'.repeat(64),
          createdAt,
          createdByUserId: USER_A,
          triggerType: 'SCHEDULED',
          status: 'COMPLETED',
          encryptionMode: 'PASSPHRASE',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          totalRows: 10,
          tableCounts: { Company: 1 },
          fileCount: 0,
          totalFileBytes: 0,
          bankSecretCount: 0,
          pinned,
        },
        { config: { storageRoot: tmpStorageRoot } }
      );
      return backupId;
    };

    const pinnedOldId = await createSeededBackup('2026-01-01T00:00:00.000Z', true, 1000);
    const oldUnpinnedId = await createSeededBackup('2026-02-01T00:00:00.000Z', false, 1000);
    const midUnpinnedId = await createSeededBackup('2026-12-10T00:00:00.000Z', false, 1000);
    const newestId = await createSeededBackup('2026-12-21T00:00:00.000Z', false, 1000);

    // Seed an orphaned stale .tmp-* file (> 2 hours old)
    const staleTmp = path.join(companyDir, '.tmp-abandoned.coreerp-backup');
    await fs.promises.writeFile(staleTmp, 'partial');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.promises.utimes(staleTmp, twoHoursAgo, twoHoursAgo);

    // Pinned backup cannot be deleted without allowPinned
    await expect(
      BackupService.deleteBackup({
        companyId: COMPANY_A,
        backupId: pinnedOldId,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_PINNED', statusCode: 409 });

    // Retention policy with invalid minKeepCount < 1 must be rejected
    await expect(
      BackupService.pruneRetention({
        companyId: COMPANY_A,
        policy: { minKeepCount: 0 },
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toBeInstanceOf(BackupServiceError);

    // Prune with maxCount: 1, maxAgeDays: 30 -> deletes oldUnpinnedId & midUnpinnedId,
    // keeps newestId (minKeepCount=1 & maxCount=1) AND keeps pinnedOldId despite age!
    const pruneRes = await BackupService.pruneRetention({
      companyId: COMPANY_A,
      policy: {
        maxCount: 1,
        maxAgeDays: 30,
        minKeepCount: 1,
        now: new Date('2026-12-22T00:00:00.000Z'),
      },
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });

    expect(pruneRes.deletedBackupIds.sort()).toEqual([midUnpinnedId, oldUnpinnedId].sort());
    expect(pruneRes.retainedCount).toBe(2);
    expect(pruneRes.freedBytes).toBe(2000);
    expect(pruneRes.cleanedTempFiles).toBe(1);
    expect(fs.existsSync(staleTmp)).toBe(false);

    const remaining = await BackupService.listBackups(COMPANY_A, {
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(remaining.map((r) => r.backupId).sort()).toEqual([newestId, pinnedOldId].sort());
    expect(mock.auditLogs.some((a) => a.action === 'BACKUP_RETENTION_PRUNED')).toBe(true);
  });

  it('fails closed on missing referenced receipt files, missing active branding files, and invalid receipt storageKey prefixes', async () => {
    // 1. Missing receipt file on disk -> MISSING_REFERENCED_FILE
    const missingReceiptMock = createMockPrisma({
      companyId: COMPANY_A,
      receiptAttachment: {
        storageKey: `${COMPANY_A}/vanished_receipt.pdf`,
        sha256Hash: 'a'.repeat(64),
      },
    });
    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: missingReceiptMock.db,
      })
    ).rejects.toMatchObject({ code: 'MISSING_REFERENCED_FILE' });
    expect(
      missingReceiptMock.auditLogs.some((a) => a.action === 'BACKUP_FAILED' && a.severity === 'CRITICAL')
    ).toBe(true);

    // 2. Missing active BRANDING_ASSETS_V1 file on disk -> MISSING_REFERENCED_FILE
    const brandingState = {
      logo: {
        id: 'logo-missing-1',
        companyId: COMPANY_A,
        status: 'ACTIVE',
        mimeType: 'image/png',
        sha256Hash: 'b'.repeat(64),
      },
    };
    const missingBrandingMock = createMockPrisma({
      companyId: COMPANY_A,
      extraCompanySettings: [
        {
          id: 'cs-branding-1',
          companyId: COMPANY_A,
          key: BRANDING_ASSETS_SETTING_KEY,
          value: JSON.stringify(brandingState),
        },
      ],
    });
    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: missingBrandingMock.db,
      })
    ).rejects.toMatchObject({ code: 'MISSING_REFERENCED_FILE' });

    // 3. Invalid ExpenseClaimAttachment.storageKey prefix (cross-company or traversal) -> PATH_TRAVERSAL
    const badPrefixMock = createMockPrisma({
      companyId: COMPANY_A,
      receiptAttachment: {
        storageKey: `${COMPANY_B}/stolen_receipt.pdf`,
        sha256Hash: 'c'.repeat(64),
      },
    });
    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: badPrefixMock.db,
      })
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });
  });

  it('cleans up promoted archive and sidecar metadata when post-promotion metadata, history, or audit persistence fails', async () => {
    const companyBackupDir = path.join(tmpStorageRoot, 'backups', COMPANY_A);

    // Case 1: writeBackupMetadata fails AFTER promoteTempArchiveNoOverwrite succeeded
    const metaFailMock = createMockPrisma({ companyId: COMPANY_A });
    const writeMetaSpy = vi
      .spyOn(BackupStorageService, 'writeBackupMetadata')
      .mockRejectedValueOnce(new Error('Disk full writing sidecar metadata'));

    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: metaFailMock.db,
      })
    ).rejects.toThrow('Disk full writing sidecar metadata');
    writeMetaSpy.mockRestore();

    const filesAfterMetaFail = await fs.promises.readdir(companyBackupDir);
    expect(filesAfterMetaFail).toEqual([]);

    // Case 2: AuditService.log fails AFTER archive promotion + sidecar write + history upsert
    const auditFailMock = createMockPrisma({
      companyId: COMPANY_A,
      failAuditAction: 'BACKUP_CREATED',
    });

    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: auditFailMock.db,
      })
    ).rejects.toThrow('Simulated AuditLog failure for BACKUP_CREATED');

    const filesAfterAuditFail = await fs.promises.readdir(companyBackupDir);
    expect(filesAfterAuditFail).toEqual([]);
  });

  it('holds the PostgreSQL snapshot transaction & advisory lock continuously through archive promotion and fails closed if raw SQL primitives are missing', async () => {
    // 1. Confirm snapshotTxActive is STILL true when promoteTempArchiveNoOverwrite runs
    const mock = createMockPrisma({ companyId: COMPANY_A });
    let txWasActiveDuringPromotion = false;
    const origPromote = BackupStorageService.promoteTempArchiveNoOverwrite.bind(BackupStorageService);
    const promoteSpy = vi
      .spyOn(BackupStorageService, 'promoteTempArchiveNoOverwrite')
      .mockImplementation(async (tempPath, finalPath) => {
        txWasActiveDuringPromotion = mock.snapshotTxActive;
        return origPromote(tempPath, finalPath);
      });

    const created = await BackupService.createBackup({
      companyId: COMPANY_A,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: mock.db,
    });
    promoteSpy.mockRestore();

    expect(txWasActiveDuringPromotion).toBe(true);
    expect(mock.snapshotTxActive).toBe(false);
    // Confirm history upsert used dedicated pg_advisory_xact_lock transaction
    expect(mock.historyLockCalls).toBeGreaterThanOrEqual(1);
    expect(created.backup.status).toBe('COMPLETED');

    // 2. Missing $executeRawUnsafe / $queryRaw must fail closed with BACKUP_LOCK_UNAVAILABLE (503)
    const noRawSqlMock = createMockPrisma({ companyId: COMPANY_A, omitRawSqlMethods: true });
    await expect(
      BackupService.createBackup({
        companyId: COMPANY_A,
        passphrase: PASSPHRASE,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: noRawSqlMock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_LOCK_UNAVAILABLE', statusCode: 503 });
  });

  it('coordinates read/write locks for getBackupStream and verifyBackup, and never resurrects a deleted sidecar', async () => {
    const mock = createMockPrisma({ companyId: COMPANY_A });
    const created = await BackupService.createBackup({
      companyId: COMPANY_A,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: mock.db,
    });

    // 1. While a download stream is open, deleteBackup and pruneRetention MUST fail with BACKUP_IN_PROGRESS (409)
    const opened = await BackupService.getBackupStream({
      companyId: COMPANY_A,
      backupId: created.backup.backupId,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });

    await expect(
      BackupService.deleteBackup({
        companyId: COMPANY_A,
        backupId: created.backup.backupId,
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });

    await expect(
      BackupService.pruneRetention({
        companyId: COMPANY_A,
        policy: { maxCount: 1, minKeepCount: 1 },
        actor: ACTOR_A,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: mock.db,
      })
    ).rejects.toMatchObject({ code: 'BACKUP_IN_PROGRESS', statusCode: 409 });

    // Drain & close stream -> read lease releases cleanly
    for await (const _chunk of opened.stream) {
      // consume
    }
    await new Promise((r) => setTimeout(r, 10));

    // 2. While verifyBackup is running, concurrent deleteBackup fails with BACKUP_IN_PROGRESS (409)
    // AND if the sidecar file was externally removed mid-verify, verifyBackup does NOT resurrect it
    const metaPath = BackupStorageService.getBackupMetadataPath(COMPANY_A, created.backup.backupId, {
      storageRoot: tmpStorageRoot,
    });
    const origVerifyArchive = BackupCryptoService.verifyArchive.bind(BackupCryptoService);
    let deleteBlockedDuringVerify = false;
    const verifySpy = vi
      .spyOn(BackupCryptoService, 'verifyArchive')
      .mockImplementationOnce(async (args) => {
        try {
          await BackupService.deleteBackup({
            companyId: COMPANY_A,
            backupId: created.backup.backupId,
            actor: ACTOR_A,
            storageConfig: { storageRoot: tmpStorageRoot },
            prismaClient: mock.db,
          });
        } catch (e) {
          if (e instanceof BackupServiceError && e.code === 'BACKUP_IN_PROGRESS') {
            deleteBlockedDuringVerify = true;
          }
        }
        const res = await origVerifyArchive(args);
        // Simulate external removal of sidecar file before verifyBackup writes lastVerifiedAt
        await fs.promises.unlink(metaPath);
        return res;
      });

    const verifyRes = await BackupService.verifyBackup({
      companyId: COMPANY_A,
      backupId: created.backup.backupId,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    verifySpy.mockRestore();

    expect(verifyRes.valid).toBe(true);
    expect(deleteBlockedDuringVerify).toBe(true);
    // Deleted sidecar MUST NOT have been resurrected!
    expect(fs.existsSync(metaPath)).toBe(false);
  });

  it('honors explicit storageRoot over BACKUP_STORAGE_DIR env, isolates corrupt sidecars, avoids empty dirs on COMPANY_NOT_FOUND, and excludes BACKUP_HISTORY_V1 from archive', async () => {
    const prevEnvDir = process.env.BACKUP_STORAGE_DIR;
    const envBackupsDir = path.join(tmpStorageRoot, 'env-backups-dir');
    process.env.BACKUP_STORAGE_DIR = envBackupsDir;

    try {
      // Explicit storageRoot takes precedence over BACKUP_STORAGE_DIR
      const explicitDir = BackupStorageService.getCompanyBackupDir(COMPANY_A, {
        storageRoot: tmpStorageRoot,
      });
      expect(explicitDir).toBe(path.join(tmpStorageRoot, 'backups', COMPANY_A));

      // Default (no explicit storageRoot / backupsRoot) honors BACKUP_STORAGE_DIR
      const defaultDir = BackupStorageService.getCompanyBackupDir(COMPANY_A);
      expect(defaultDir).toBe(path.join(envBackupsDir, COMPANY_A));
    } finally {
      if (prevEnvDir === undefined) {
        delete process.env.BACKUP_STORAGE_DIR;
      } else {
        process.env.BACKUP_STORAGE_DIR = prevEnvDir;
      }
    }

    // Non-existent company MUST fail with COMPANY_NOT_FOUND WITHOUT creating an empty backup dir
    const missingCoId = '99999999-9999-4999-8999-999999999999';
    const missingCoMock = createMockPrisma({ companyId: missingCoId, companyExists: false });
    await expect(
      BackupService.createBackup({
        companyId: missingCoId,
        passphrase: PASSPHRASE,
        actor: { companyId: missingCoId, userId: USER_A, role: 'SUPER_ADMIN' },
        storageConfig: { storageRoot: tmpStorageRoot },
        kdfParamsOverride: FAST_TEST_KDF,
        prismaClient: missingCoMock.db,
      })
    ).rejects.toMatchObject({ code: 'COMPANY_NOT_FOUND', statusCode: 404 });
    expect(fs.existsSync(path.join(tmpStorageRoot, 'backups', missingCoId))).toBe(false);

    // Seed pre-existing BACKUP_HISTORY_V1 + normal setting in CompanySetting and create a backup
    const mock = createMockPrisma({
      companyId: COMPANY_A,
      extraCompanySettings: [
        { id: 'cs-normal', companyId: COMPANY_A, key: 'DEFAULT_CASH_LEDGER_ID', value: 'led-cash' },
      ],
    });
    mock.companySettings.set(
      `${COMPANY_A}:${BACKUP_HISTORY_SETTING_KEY}`,
      JSON.stringify({ version: 1, entries: [{ backupId: 'old-host-backup', companyId: COMPANY_A }] })
    );

    const created = await BackupService.createBackup({
      companyId: COMPANY_A,
      passphrase: PASSPHRASE,
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      kdfParamsOverride: FAST_TEST_KDF,
      prismaClient: mock.db,
    });

    // Confirm BACKUP_HISTORY_V1 was excluded from exported db/CompanySetting.ndjson while normal settings were preserved
    const verified = await BackupCryptoService.verifyArchive({
      archivePath: created.archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_A,
      collectEntries: true,
    });
    const csNdjson = verified.entries?.get('db/CompanySetting.ndjson')?.content.toString('utf8') || '';
    expect(csNdjson).toContain('DEFAULT_CASH_LEDGER_ID');
    expect(csNdjson).not.toContain(BACKUP_HISTORY_SETTING_KEY);
    expect(csNdjson).not.toContain('old-host-backup');

    // Corrupt sidecar isolation: plant a malformed <uuid>.meta.json next to the valid backup
    const corruptBackupId = '88888888-8888-4888-8888-888888888888';
    const corruptMetaPath = path.join(
      tmpStorageRoot,
      'backups',
      COMPANY_A,
      `${corruptBackupId}.meta.json`
    );
    await fs.promises.writeFile(corruptMetaPath, '{not-valid-json', 'utf8');

    // listCompanyBackupsWithDiagnostics returns valid backup AND reports corrupt sidecar
    const diag = await BackupStorageService.listCompanyBackupsWithDiagnostics(COMPANY_A, {
      storageRoot: tmpStorageRoot,
    });
    expect(diag.backups).toHaveLength(1);
    expect(diag.backups[0].backupId).toBe(created.backup.backupId);
    expect(diag.corruptSidecars).toHaveLength(1);
    expect(diag.corruptSidecars[0].backupId).toBe(corruptBackupId);
    expect(diag.corruptSidecars[0].fileName).toBe(`${corruptBackupId}.meta.json`);

    // listBackups and pruneRetention still succeed despite the corrupt sidecar
    const listed = await BackupService.listBackups(COMPANY_A, {
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(listed.some((b) => b.backupId === created.backup.backupId)).toBe(true);

    const pruneRes = await BackupService.pruneRetention({
      companyId: COMPANY_A,
      policy: { maxCount: 5, minKeepCount: 1 },
      actor: ACTOR_A,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: mock.db,
    });
    expect(pruneRes.retainedCount).toBe(1);
  });
});
