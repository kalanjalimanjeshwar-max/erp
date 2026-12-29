import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BRANDING_ASSETS_SETTING_KEY } from '../../src/shared/branding.js';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_VERSION,
  BackupArchiveManifest,
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import {
  BACKUP_SECRET_REF_PREFIX,
  BackupSecretBridge,
  PortableBankSecretsPayload,
} from '../../src/server/security/backup-secret-bridge.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BACKUP_HISTORY_SETTING_KEY } from '../../src/server/services/backup.service.js';
import {
  RestoreFileError,
  StagedCompanyFileRestore,
} from '../../src/server/services/restore-file.service.js';
import {
  RestoreValidationError,
  RestoreValidatorService,
  ValidatedRestoreFile,
} from '../../src/server/services/restore-validator.service.js';

const FAST_KDF: BackupScryptParams = { N: 16384, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Correct-Restore-Passphrase-2026!#';
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const GROUP_ROOT_ID = '44444444-4444-4444-8444-444444444444';
const GROUP_CHILD_ID = '55555555-5555-4555-8555-555555555555';
const LEDGER_ID = '66666666-6666-4666-8666-666666666666';
const BANK_ACCOUNT_ID = '77777777-7777-4777-8777-777777777777';
const ATTACHMENT_ID = '88888888-8888-4888-8888-888888888888';
const BRANDING_LOGO_ID = '99999999-9999-4999-8999-999999999999';
const NOW_ISO = '2026-12-22T00:00:00.000Z';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildMinimalCompanyRows(overrides?: {
  rowsByModel?: Record<string, Record<string, unknown>[]>;
  receiptContent?: Buffer;
  brandingPng?: Buffer;
  brandingMeta?: Buffer;
  bankAccountSecretRef?: string;
}): {
  rowsByModel: Map<string, Record<string, unknown>[]>;
  extraEntries: Array<{ path: string; content: Buffer }>;
  secretsPayload: PortableBankSecretsPayload;
} {
  const receiptBytes = overrides?.receiptContent ?? Buffer.from('PDF-RECEIPT-DATA-123');
  const receiptSha = sha256Hex(receiptBytes);
  const brandingBytes = overrides?.brandingPng ?? Buffer.from('PNG-LOGO-BYTES-456');
  const brandingSha = sha256Hex(brandingBytes);
  const brandingMetaBytes =
    overrides?.brandingMeta ??
    Buffer.from(
      JSON.stringify({
        id: BRANDING_LOGO_ID,
        slot: 'logo',
        mimeType: 'image/png',
        sha256Hash: brandingSha,
      })
    );

  const secretRef =
    overrides?.bankAccountSecretRef ??
    `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`;

  const secretsPayload: PortableBankSecretsPayload = {
    version: 1,
    companyId: COMPANY_ID,
    secretCount: 1,
    secrets: {
      [secretRef]: {
        refId: secretRef,
        surface: 'CompanyBankAccount',
        recordId: BANK_ACCOUNT_ID,
        fieldPath: 'accountNumber',
        plaintext: 'ACC-9876543210-SECRET',
        sourceWasEncrypted: true,
      },
    },
  };

  const rowsByModel = new Map<string, Record<string, unknown>[]>();
  for (const desc of BACKUP_COMPANY_MODELS) {
    rowsByModel.set(desc.modelName, []);
  }

  rowsByModel.set('Company', [
    {
      id: COMPANY_ID,
      code: 'ACME',
      name: 'Acme Industries',
      currency: 'USD',
      timezone: 'UTC',
      isConfigured: true,
      country: 'US',
      fiscalYearStartMonth: 1,
      defaultDocumentLanguage: 'EN',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('User', [
    {
      id: SUPER_ADMIN_ID,
      companyId: COMPANY_ID,
      email: 'super@acme.test',
      fullName: 'Super Admin',
      passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 3,
      failedLoginAttempts: 0,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('CompanySetting', [
    {
      id: 'aaaa1111-1111-4111-8111-111111111111',
      companyId: COMPANY_ID,
      key: BRANDING_ASSETS_SETTING_KEY,
      value: JSON.stringify({
        logo: {
          id: BRANDING_LOGO_ID,
          status: 'ACTIVE',
          mimeType: 'image/png',
          sha256Hash: brandingSha,
        },
      }),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      id: 'aaaa2222-2222-4222-8222-222222222222',
      companyId: COMPANY_ID,
      key: BACKUP_HISTORY_SETTING_KEY,
      value: JSON.stringify([{ backupId: 'old-host-history' }]),
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('AccountGroup', [
    {
      id: GROUP_ROOT_ID,
      companyId: COMPANY_ID,
      code: '1000',
      name: 'Assets',
      rootType: 'ASSET',
      parentGroupId: null,
      isSystem: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    {
      id: GROUP_CHILD_ID,
      companyId: COMPANY_ID,
      code: '1100',
      name: 'Cash & Bank',
      rootType: 'ASSET',
      parentGroupId: GROUP_ROOT_ID,
      isSystem: true,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('AccountLedger', [
    {
      id: LEDGER_ID,
      companyId: COMPANY_ID,
      groupId: GROUP_CHILD_ID,
      code: '1101',
      name: 'Cash',
      currency: 'USD',
      isActive: true,
      openingBalance: '1250.5000',
      openingBalanceType: 'DEBIT',
      employeeId: null,
      paymentClassification: null,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('CompanyBankAccount', [
    {
      id: BANK_ACCOUNT_ID,
      companyId: COMPANY_ID,
      bankName: 'Test National Bank',
      accountHolderName: 'Acme Industries',
      accountNumber: secretRef,
      routingCode: null,
      branchName: null,
      swiftBic: null,
      iban: null,
      upiId: null,
      accountType: 'CURRENT',
      currency: 'USD',
      isDefault: true,
      isActive: true,
      showOnInvoices: true,
      showOnQuotations: false,
      ledgerId: LEDGER_ID,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ]);

  rowsByModel.set('ExpenseClaimAttachment', [
    {
      id: ATTACHMENT_ID,
      claimId: null,
      companyId: COMPANY_ID,
      fileName: 'receipt-1.pdf',
      storageKey: `${COMPANY_ID}/receipt-1.pdf`,
      mimeType: 'application/pdf',
      fileSizeBytes: receiptBytes.length,
      sha256Hash: receiptSha,
      uploadedByUserId: SUPER_ADMIN_ID,
      createdAt: NOW_ISO,
    },
  ]);

  if (overrides?.rowsByModel) {
    for (const [modelName, rows] of Object.entries(overrides.rowsByModel)) {
      rowsByModel.set(modelName, rows);
    }
  }

  const extraEntries = [
    {
      path: `files/receipts/${COMPANY_ID}/receipt-1.pdf`,
      content: receiptBytes,
    },
    {
      path: `files/branding/${COMPANY_ID}/${BRANDING_LOGO_ID}.png`,
      content: brandingBytes,
    },
    {
      path: `files/branding/${COMPANY_ID}/${BRANDING_LOGO_ID}.meta.json`,
      content: brandingMetaBytes,
    },
  ];

  return { rowsByModel, extraEntries, secretsPayload };
}

async function writeArchiveFixture(
  tempDir: string,
  options?: {
    rowsByModel?: Record<string, Record<string, unknown>[]>;
    manifestOverrides?: Partial<{
      schemaVersion: string;
      migrationCount: number;
    }>;
    omitModels?: string[];
    addEntries?: Array<{ path: string; kind: 'database' | 'file' | 'secrets'; content: Buffer; rowCount?: number }>;
    dropEntryPaths?: string[];
    receiptContent?: Buffer;
    brandingPng?: Buffer;
    secretsPayloadOverride?: PortableBankSecretsPayload;
  }
): Promise<string> {
  const { rowsByModel, extraEntries, secretsPayload } = buildMinimalCompanyRows({
    rowsByModel: options?.rowsByModel,
    receiptContent: options?.receiptContent,
    brandingPng: options?.brandingPng,
  });

  const omitSet = new Set(options?.omitModels ?? []);
  const dropSet = new Set(options?.dropEntryPaths ?? []);
  const effectiveSecrets = options?.secretsPayloadOverride ?? secretsPayload;
  const exportedModels = BACKUP_COMPANY_MODELS.filter((m) => !omitSet.has(m.modelName)).map(
    (m) => m.modelName
  );
  if (options?.addEntries) {
    for (const extra of options.addEntries) {
      if (extra.kind === 'database' && extra.path.startsWith('db/') && extra.path.endsWith('.ndjson')) {
        exportedModels.push(extra.path.slice(3, -7));
      }
    }
  }

  const archivePath = path.join(tempDir, `fixture-${crypto.randomUUID()}.coreerp-backup`);
  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId: COMPANY_ID,
      companyCode: 'ACME',
      companyName: 'Acme Industries',
      createdAt: NOW_ISO,
      schemaVersion: options?.manifestOverrides?.schemaVersion ?? CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: options?.manifestOverrides?.migrationCount ?? CURRENT_BACKUP_MIGRATION_COUNT,
      encryptionMode: 'PASSPHRASE',
      exportedModels,
      excludedGlobalModels: ['SystemSetting'],
      bankSecretCount: Object.keys(effectiveSecrets.secrets).length,
      kdfParamsOverride: FAST_KDF,
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        if (omitSet.has(desc.modelName)) continue;
        const rows = rowsByModel.get(desc.modelName) ?? [];
        const ndjson = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(ndjson, 'utf8'),
          rowCount: rows.length,
        });
      }

      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(JSON.stringify(effectiveSecrets), 'utf8'),
      });

      for (const f of extraEntries) {
        if (dropSet.has(f.path)) continue;
        const sourceArea = f.path.startsWith('files/receipts/') ? 'receipts' : 'branding';
        await writer.writeBufferEntry({
          path: f.path,
          kind: 'file',
          content: f.content,
          sourceArea,
        });
      }

      if (options?.addEntries) {
        for (const extra of options.addEntries) {
          await writer.writeBufferEntry({
            path: extra.path,
            kind: extra.kind,
            content: extra.content,
            rowCount: extra.rowCount,
          });
        }
      }
    },
  });

  return archivePath;
}

describe('Phase 11C Sub-phase A — RestoreValidatorService', () => {
  let tempDir: string;
  const origBankKey = process.env.BANK_ENCRYPTION_KEY;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-restore-val-'));
    process.env.BANK_ENCRYPTION_KEY = KEY_A;
    EncryptionService.resetKeyRingForTesting();
  });

  afterEach(async () => {
    if (origBankKey === undefined) {
      delete process.env.BANK_ENCRYPTION_KEY;
    } else {
      process.env.BANK_ENCRYPTION_KEY = origBankKey;
    }
    EncryptionService.resetKeyRingForTesting();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('validates a complete archive, strips host BACKUP_HISTORY_V1, and re-encrypts bank secrets under a rotated BANK_ENCRYPTION_KEY', async () => {
    const archivePath = await writeArchiveFixture(tempDir);

    // Simulate restore onto a brand-new server with rotated BANK_ENCRYPTION_KEY
    process.env.BANK_ENCRYPTION_KEY = KEY_B;
    EncryptionService.resetKeyRingForTesting();

    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath,
      passphrase: PASSPHRASE,
      requireActiveSuperAdmin: true,
    });

    try {
      expect(bundle.summary.valid).toBe(true);
      expect(bundle.summary.companyId).toBe(COMPANY_ID);
      expect(bundle.summary.activeSuperAdminCount).toBe(1);
      expect(bundle.summary.strippedHostBackupHistoryRows).toBe(1);
      expect(bundle.files).toHaveLength(3);

      // BACKUP_HISTORY_V1 must be stripped from CompanySetting rows
      const settings = bundle.hydratedRowsByModel.get('CompanySetting') ?? [];
      expect(settings.some((s) => s.key === BACKUP_HISTORY_SETTING_KEY)).toBe(false);

      // Bank secret must be re-encrypted under KEY_B (not plaintext, not ref token!)
      const bankRows = bundle.hydratedRowsByModel.get('CompanyBankAccount') ?? [];
      const encryptedAcctNum = String(bankRows[0].accountNumber);
      expect(encryptedAcctNum.startsWith(BACKUP_SECRET_REF_PREFIX)).toBe(false);
      expect(encryptedAcctNum).not.toContain('ACC-9876543210-SECRET');
      expect(EncryptionService.decrypt(encryptedAcctNum)).toBe('ACC-9876543210-SECRET');

      // Re-encrypted value must fail under old KEY_A
      process.env.BANK_ENCRYPTION_KEY = KEY_A;
      EncryptionService.resetKeyRingForTesting();
      expect(() => EncryptionService.decrypt(encryptedAcctNum)).toThrow();
    } finally {
      bundle.dispose();
    }
  });

  it('rejects wrong passphrase and tampered archive ciphertext', async () => {
    const archivePath = await writeArchiveFixture(tempDir);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath,
        passphrase: 'Wrong-Passphrase-999!',
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    // Tamper with a ciphertext byte near the middle of the archive
    const raw = await fs.promises.readFile(archivePath);
    const mid = Math.floor(raw.length / 2);
    raw[mid] = raw[mid] ^ 0xff;
    const tamperedPath = path.join(tempDir, 'tampered.coreerp-backup');
    await fs.promises.writeFile(tamperedPath, raw);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: tamperedPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('rejects incompatible schemaVersion and migrationCount', async () => {
    const badSchemaPath = await writeArchiveFixture(tempDir, {
      manifestOverrides: { schemaVersion: '20250101000000_obsolete_schema' },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: badSchemaPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'INCOMPATIBLE_SCHEMA' });

    const badMigrationPath = await writeArchiveFixture(tempDir, {
      manifestOverrides: { migrationCount: 99 },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: badMigrationPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'INCOMPATIBLE_MIGRATION' });
  });

  it('rejects missing required models and unexpected global SystemSetting model', async () => {
    const missingModelPath = await writeArchiveFixture(tempDir, {
      omitModels: ['PaymentVoucher'],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: missingModelPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'MISSING_MODEL' });

    const globalModelPath = await writeArchiveFixture(tempDir, {
      addEntries: [
        {
          path: 'db/SystemSetting.ndjson',
          kind: 'database',
          content: Buffer.from(JSON.stringify({ id: crypto.randomUUID(), key: 'k', value: 'v' }) + '\n'),
          rowCount: 1,
        },
      ],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: globalModelPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'UNEXPECTED_MODEL', statusCode: 400 });

    const ephemeralPushPath = await writeArchiveFixture(tempDir, {
      addEntries: [
        {
          path: 'db/PushSubscription.ndjson',
          kind: 'database',
          content: Buffer.from(
            JSON.stringify({
              id: crypto.randomUUID(),
              companyId: COMPANY_ID,
              userId: crypto.randomUUID(),
              endpointHash: 'a'.repeat(64),
            }) + '\n'
          ),
          rowCount: 1,
        },
      ],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: ephemeralPushPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'UNEXPECTED_MODEL', statusCode: 400 });
  });

  it('rejects broken FK references, self-reference cycles, duplicate IDs, and unique constraint violations', async () => {
    // 1. Broken FK (AccountLedger.groupId -> nonexistent group)
    const brokenFkPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        AccountLedger: [
          {
            id: LEDGER_ID,
            companyId: COMPANY_ID,
            groupId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            code: '1101',
            name: 'Cash',
            currency: 'USD',
            isActive: true,
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: brokenFkPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_KEY_VIOLATION' });

    // 2. Self-reference cycle in AccountGroup
    const cyclePath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        AccountGroup: [
          {
            id: GROUP_ROOT_ID,
            companyId: COMPANY_ID,
            code: '1000',
            name: 'Assets',
            rootType: 'ASSET',
            parentGroupId: GROUP_CHILD_ID,
            isSystem: true,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: GROUP_CHILD_ID,
            companyId: COMPANY_ID,
            code: '1100',
            name: 'Cash & Bank',
            rootType: 'ASSET',
            parentGroupId: GROUP_ROOT_ID,
            isSystem: true,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: cyclePath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'CYCLE_DETECTED' });

    // 3. Compound unique violation on AccountGroup(companyId, code)
    const dupUniquePath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        AccountGroup: [
          {
            id: GROUP_ROOT_ID,
            companyId: COMPANY_ID,
            code: '1000',
            name: 'Assets',
            rootType: 'ASSET',
            parentGroupId: null,
            isSystem: true,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: GROUP_CHILD_ID,
            companyId: COMPANY_ID,
            code: '1000',
            name: 'Duplicate Code Group',
            rootType: 'ASSET',
            parentGroupId: GROUP_ROOT_ID,
            isSystem: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: dupUniquePath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION' });
  });

  it('rejects invalid Decimal, invalid Date, missing receipt file, and missing active SUPER_ADMIN', async () => {
    const badDecimalPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        AccountLedger: [
          {
            id: LEDGER_ID,
            companyId: COMPANY_ID,
            groupId: GROUP_CHILD_ID,
            code: '1101',
            name: 'Cash',
            currency: 'USD',
            isActive: true,
            openingBalance: 12.5, // float instead of canonical string!
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: badDecimalPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'INVALID_DECIMAL' });

    const missingFilePath = await writeArchiveFixture(tempDir, {
      dropEntryPaths: [`files/receipts/${COMPANY_ID}/receipt-1.pdf`],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: missingFilePath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE' });

    const noSuperAdminPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        User: [
          {
            id: SUPER_ADMIN_ID,
            companyId: COMPANY_ID,
            email: 'emp@acme.test',
            fullName: 'Inactive Admin',
            passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
            role: 'SUPER_ADMIN',
            isActive: false,
            tokenVersion: 1,
            failedLoginAttempts: 0,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath: noSuperAdminPath,
        passphrase: PASSPHRASE,
        requireActiveSuperAdmin: true,
      })
    ).rejects.toMatchObject({ code: 'MISSING_SUPER_ADMIN' });
  });

  it('rejects cross-company archive with explicit COMPANY_MISMATCH (403) when expectedCompanyId does not match', async () => {
    const archivePath = await writeArchiveFixture(tempDir);

    await expect(
      RestoreValidatorService.validateAndParseArchive({
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_B_ID,
      })
    ).rejects.toMatchObject({ code: 'COMPANY_MISMATCH', statusCode: 403 });
  });

  it('validates Prisma DMMF enums, SQL partial unique indexes, SQL CHECK constraints, and EmployeeWorkPolicyRevision overlaps', async () => {
    // 1. Invalid DMMF enum value (User.role = 'BOGUS_ROLE')
    const badEnumPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        User: [
          {
            id: SUPER_ADMIN_ID,
            companyId: COMPANY_ID,
            email: 'super@acme.test',
            fullName: 'Super Admin',
            passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
            role: 'BOGUS_ROLE',
            isActive: true,
            tokenVersion: 1,
            failedLoginAttempts: 0,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: badEnumPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });

    // 2. Partial unique index: two active default CompanyBankAccount rows for same company
    const bank2Id = '77777777-7777-4777-8777-777777777778';
    const dupDefaultBankPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        CompanyBankAccount: [
          {
            id: BANK_ACCOUNT_ID,
            companyId: COMPANY_ID,
            bankName: 'Bank 1',
            accountHolderName: 'Acme',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: LEDGER_ID,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: bank2Id,
            companyId: COMPANY_ID,
            bankName: 'Bank 2',
            accountHolderName: 'Acme',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: false,
            showOnQuotations: false,
            ledgerId: LEDGER_ID,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: dupDefaultBankPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION', statusCode: 409 });

    // 3. SQL CHECK constraint: PaymentVoucher.amount <= 0
    const badPvCheckPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        PaymentVoucher: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            voucherNumber: 'PV-001',
            voucherDate: NOW_ISO,
            category: 'GENERAL',
            paidToLedgerId: LEDGER_ID,
            paymentFromLedgerId: LEDGER_ID,
            amount: '0.0000',
            paymentMethod: 'CASH',
            narration: 'Invalid zero voucher',
            status: 'DRAFT',
            createdByUserId: SUPER_ADMIN_ID,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: badPvCheckPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });

    // 4. Overlapping EmployeeWorkPolicyRevision date ranges (SQL trigger invariant)
    const empId = crypto.randomUUID();
    const overlapPolicyPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Employee: [
          {
            id: empId,
            companyId: COMPANY_ID,
            employeeCode: 'EMP-1',
            fullName: 'Policy Test Emp',
            dateOfJoining: '2025-01-01T00:00:00.000Z',
            status: 'ACTIVE',
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        EmployeeWorkPolicyRevision: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            employeeId: empId,
            dailyWorkingHours: '8.00',
            monthlyLeaveAllowance: '2.00',
            effectiveFrom: '2025-01-01T00:00:00.000Z',
            effectiveTo: '2025-06-30T00:00:00.000Z',
            createdByUserId: SUPER_ADMIN_ID,
            createdAt: NOW_ISO,
          },
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            employeeId: empId,
            dailyWorkingHours: '7.50',
            monthlyLeaveAllowance: '2.50',
            effectiveFrom: '2025-06-15T00:00:00.000Z', // overlaps previous range!
            effectiveTo: '2025-12-31T00:00:00.000Z',
            createdByUserId: SUPER_ADMIN_ID,
            createdAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: overlapPolicyPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });
  });

  it('rejects unreferenced archive files, empty receipt sha256Hash, and malformed ACTIVE branding metadata', async () => {
    // 1. Unreferenced file under files/receipts/<companyId>/
    const unrefFilePath = await writeArchiveFixture(tempDir, {
      addEntries: [
        {
          path: `files/receipts/${COMPANY_ID}/orphan-sneaky.pdf`,
          kind: 'file',
          content: Buffer.from('ORPHAN-UNREFERENCED-FILE'),
        },
      ],
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: unrefFilePath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });

    // 2. Empty ExpenseClaimAttachment.sha256Hash (must fail closed, never bypass hash check)
    const emptyShaPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        ExpenseClaimAttachment: [
          {
            id: ATTACHMENT_ID,
            claimId: null,
            companyId: COMPANY_ID,
            fileName: 'receipt-1.pdf',
            storageKey: `${COMPANY_ID}/receipt-1.pdf`,
            mimeType: 'application/pdf',
            fileSizeBytes: 20,
            sha256Hash: '',
            uploadedByUserId: SUPER_ADMIN_ID,
            createdAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: emptyShaPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'FILE_HASH_MISMATCH', statusCode: 422 });

    // 3. Malformed ACTIVE branding slot (unsupported mimeType / missing id) must fail closed
    const badBrandingPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        CompanySetting: [
          {
            id: 'aaaa1111-1111-4111-8111-111111111111',
            companyId: COMPANY_ID,
            key: BRANDING_ASSETS_SETTING_KEY,
            value: JSON.stringify({
              logo: {
                id: BRANDING_LOGO_ID,
                status: 'ACTIVE',
                mimeType: 'application/x-executable', // invalid!
                sha256Hash: 'a'.repeat(64),
              },
            }),
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateAndParseArchive({ archivePath: badBrandingPath, passphrase: PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });
  });

  it('rejects tampered Notification_audience_target_chk rows during archive preview validation (Phase 12B)', async () => {
    // 1. Tampered archive: ADMIN_ONLY with non-null targetUserId must fail preview validation before restore
    const badAdminTargetArchive = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Notification: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            dedupeKey: 'TAMPERED_ADMIN_WITH_TARGET',
            type: 'PAYROLL_MONTH_END_REMINDER',
            severity: 'WARN',
            audience: 'ADMIN_ONLY',
            targetUserId: SUPER_ADMIN_ID,
            title: 'Tampered Admin Notification',
            message: 'ADMIN_ONLY must never specify targetUserId.',
            actionUrl: '/payroll',
            status: 'ACTIVE',
            resolvedAt: null,
            metadata: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: badAdminTargetArchive,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_ID,
      })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });

    // 2. Tampered archive: TARGET_USER with null targetUserId must fail preview validation before restore
    const badTargetNullArchive = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Notification: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            dedupeKey: 'TAMPERED_TARGET_NULL',
            type: 'EMPLOYEE_UPDATE',
            severity: 'INFO',
            audience: 'TARGET_USER',
            targetUserId: null,
            title: 'Tampered Target Notification',
            message: 'TARGET_USER must always specify targetUserId.',
            actionUrl: '/self-service',
            status: 'ACTIVE',
            resolvedAt: null,
            metadata: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: badTargetNullArchive,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_ID,
      })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });

    // 3. Valid archive with both ADMIN_ONLY (null targetUserId) and TARGET_USER (valid User.id) passes preview
    const validNotificationsArchive = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Notification: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            dedupeKey: 'VALID_ADMIN_ONLY',
            type: 'PAYROLL_MONTH_END_REMINDER',
            severity: 'WARN',
            audience: 'ADMIN_ONLY',
            targetUserId: null,
            title: 'Valid Admin Notification',
            message: 'Admins only.',
            actionUrl: '/payroll',
            status: 'ACTIVE',
            resolvedAt: null,
            metadata: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            dedupeKey: 'VALID_TARGET_USER',
            type: 'EMPLOYEE_UPDATE',
            severity: 'INFO',
            audience: 'TARGET_USER',
            targetUserId: SUPER_ADMIN_ID,
            title: 'Valid Targeted Notification',
            message: 'Targeted to user.',
            actionUrl: '/self-service',
            status: 'ACTIVE',
            resolvedAt: null,
            metadata: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    const validSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: validNotificationsArchive,
      passphrase: PASSPHRASE,
      expectedCompanyId: COMPANY_ID,
    });
    expect(validSummary.valid).toBe(true);
    expect(validSummary.tableCounts.Notification).toBe(2);
  });

  it('Phase 4A: allows simultaneous HQ (branchId: null) and per-branch active default banks, while rejecting duplicate HQ or per-branch defaults', async () => {
    const branchAId = crypto.randomUUID();
    const branchBId = crypto.randomUUID();
    const bankBranchAId = crypto.randomUUID();
    const bankBranchBId = crypto.randomUUID();
    const dupBankId = crypto.randomUUID();
    const ledgerHqId = LEDGER_ID;
    const ledgerBranchAId = crypto.randomUUID();
    const ledgerBranchBId = crypto.randomUUID();

    // Valid: 1 HQ default (branchId = null) + 1 Branch A default + 1 Branch B default
    const validDualDefaultsPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Branch: [
          {
            id: branchAId,
            companyId: COMPANY_ID,
            code: 'BR-A',
            name: 'Branch Alpha',
            isActive: true,
            isHeadquarters: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: branchBId,
            companyId: COMPANY_ID,
            code: 'BR-B',
            name: 'Branch Beta',
            isActive: true,
            isHeadquarters: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        AccountLedger: [
          {
            id: ledgerHqId,
            companyId: COMPANY_ID,
            branchId: null,
            groupId: GROUP_CHILD_ID,
            code: '1101',
            name: 'HQ Cash & Bank',
            currency: 'USD',
            isActive: true,
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: ledgerBranchAId,
            companyId: COMPANY_ID,
            branchId: branchAId,
            groupId: GROUP_CHILD_ID,
            code: '1102',
            name: 'Alpha Bank Ledger',
            currency: 'USD',
            isActive: true,
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: ledgerBranchBId,
            companyId: COMPANY_ID,
            branchId: branchBId,
            groupId: GROUP_CHILD_ID,
            code: '1103',
            name: 'Beta Bank Ledger',
            currency: 'USD',
            isActive: true,
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        CompanyBankAccount: [
          {
            id: BANK_ACCOUNT_ID,
            companyId: COMPANY_ID,
            branchId: null,
            bankName: 'HQ Bank',
            accountHolderName: 'Acme HQ',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: ledgerHqId,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: bankBranchAId,
            companyId: COMPANY_ID,
            branchId: branchAId,
            bankName: 'Alpha Bank',
            accountHolderName: 'Acme Alpha',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: ledgerBranchAId,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: bankBranchBId,
            companyId: COMPANY_ID,
            branchId: branchBId,
            bankName: 'Beta Bank',
            accountHolderName: 'Acme Beta',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: ledgerBranchBId,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    const okSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: validDualDefaultsPath,
      passphrase: PASSPHRASE,
    });
    expect(okSummary.valid).toBe(true);
    expect(okSummary.tableCounts.CompanyBankAccount).toBe(3);

    // Invalid: Two active default banks on the SAME branch
    const dupBranchDefaultPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Branch: [
          {
            id: branchAId,
            companyId: COMPANY_ID,
            code: 'BR-A',
            name: 'Branch Alpha',
            isActive: true,
            isHeadquarters: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        CompanyBankAccount: [
          {
            id: BANK_ACCOUNT_ID,
            companyId: COMPANY_ID,
            branchId: branchAId,
            bankName: 'Alpha Bank 1',
            accountHolderName: 'Acme',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: LEDGER_ID,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: dupBankId,
            companyId: COMPANY_ID,
            branchId: branchAId,
            bankName: 'Alpha Bank 2',
            accountHolderName: 'Acme',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: false,
            showOnQuotations: false,
            ledgerId: LEDGER_ID,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: dupBranchDefaultPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION', statusCode: 409 });
  });

  it('Phase 4A: enforces DocumentNumberSequence partial uniqueness and rejects cross-branch accounting links before restore', async () => {
    const branchAId = crypto.randomUUID();
    const branchBId = crypto.randomUUID();

    // 1. Duplicate shared (branchId = null) DocumentNumberSequence
    const dupSharedSeqPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        DocumentNumberSequence: [
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            branchId: null,
            documentType: 'INVOICE',
            prefix: 'INV',
            fiscalYear: '2026',
            currentNumber: 5,
            paddingZeros: 5,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: crypto.randomUUID(),
            companyId: COMPANY_ID,
            branchId: null,
            documentType: 'INVOICE',
            prefix: 'INV',
            fiscalYear: '2026',
            currentNumber: 9,
            paddingZeros: 5,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: dupSharedSeqPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION', statusCode: 409 });

    // 2. Cross-branch CompanyBankAccount <-> AccountLedger mismatch rejected
    const ledgerBId = crypto.randomUUID();
    const crossBranchBankPath = await writeArchiveFixture(tempDir, {
      rowsByModel: {
        Branch: [
          {
            id: branchAId,
            companyId: COMPANY_ID,
            code: 'BR-A',
            name: 'Alpha',
            isActive: true,
            isHeadquarters: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
          {
            id: branchBId,
            companyId: COMPANY_ID,
            code: 'BR-B',
            name: 'Beta',
            isActive: true,
            isHeadquarters: false,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        AccountLedger: [
          {
            id: ledgerBId,
            companyId: COMPANY_ID,
            branchId: branchBId,
            groupId: GROUP_CHILD_ID,
            code: '1199',
            name: 'Beta Only Bank Ledger',
            currency: 'USD',
            isActive: true,
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
            employeeId: null,
            paymentClassification: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        CompanyBankAccount: [
          {
            id: BANK_ACCOUNT_ID,
            companyId: COMPANY_ID,
            branchId: branchAId,
            bankName: 'Alpha Bank',
            accountHolderName: 'Acme Alpha',
            accountNumber: `${BACKUP_SECRET_REF_PREFIX}CompanyBankAccount:${BANK_ACCOUNT_ID}:accountNumber`,
            routingCode: null,
            branchName: null,
            swiftBic: null,
            iban: null,
            upiId: null,
            accountType: 'CURRENT',
            currency: 'USD',
            isDefault: true,
            isActive: true,
            showOnInvoices: true,
            showOnQuotations: false,
            ledgerId: ledgerBId, // belongs to Branch B!
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
      },
    });
    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: crossBranchBankPath,
        passphrase: PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });
  });
});

describe('Phase 11C Sub-phase C — StagedCompanyFileRestore', () => {
  let storageRoot: string;

  beforeEach(async () => {
    storageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-restore-files-'));
  });

  afterEach(async () => {
    await fs.promises.rm(storageRoot, { recursive: true, force: true });
  });

  it('stages, verifies SHA-256, promotes files cleanly, and never touches Company B or _setup', async () => {
    // Seed existing Company B & _setup files
    const companyBReceiptDir = path.join(storageRoot, 'receipts', COMPANY_B_ID);
    const setupBrandingDir = path.join(storageRoot, 'branding', '_setup');
    await fs.promises.mkdir(companyBReceiptDir, { recursive: true });
    await fs.promises.mkdir(setupBrandingDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyBReceiptDir, 'b.pdf'), 'COMPANY-B-RECEIPT');
    await fs.promises.writeFile(path.join(setupBrandingDir, 'setup.png'), 'SETUP-ASSET');

    // Seed pre-existing Company A receipt that should be replaced
    const companyAReceiptDir = path.join(storageRoot, 'receipts', COMPANY_ID);
    await fs.promises.mkdir(companyAReceiptDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyAReceiptDir, 'stale.pdf'), 'STALE-A');

    const newReceipt = Buffer.from('RESTORED-RECEIPT-A');
    const newLogo = Buffer.from('RESTORED-LOGO-A');
    const files: ValidatedRestoreFile[] = [
      {
        sourceArea: 'receipts',
        fileName: 'restored.pdf',
        archivePath: `files/receipts/${COMPANY_ID}/restored.pdf`,
        sha256: sha256Hex(newReceipt),
        byteLength: newReceipt.length,
        content: newReceipt,
      },
      {
        sourceArea: 'branding',
        fileName: 'logo.png',
        archivePath: `files/branding/${COMPANY_ID}/logo.png`,
        sha256: sha256Hex(newLogo),
        byteLength: newLogo.length,
        content: newLogo,
      },
    ];

    const stager = await StagedCompanyFileRestore.stageFiles({
      companyId: COMPANY_ID,
      restoreId: crypto.randomUUID(),
      files,
      storageConfig: { storageRoot },
    });

    // Live files must NOT change until promoteStagedFiles() is called
    expect(await fs.promises.readFile(path.join(companyAReceiptDir, 'stale.pdf'), 'utf8')).toBe('STALE-A');

    await stager.promoteStagedFiles();
    await stager.cleanup();

    // Restored files are live and stale file is gone
    expect(await fs.promises.readFile(path.join(companyAReceiptDir, 'restored.pdf'), 'utf8')).toBe(
      'RESTORED-RECEIPT-A'
    );
    expect(fs.existsSync(path.join(companyAReceiptDir, 'stale.pdf'))).toBe(false);
    expect(
      await fs.promises.readFile(path.join(storageRoot, 'branding', COMPANY_ID, 'logo.png'), 'utf8')
    ).toBe('RESTORED-LOGO-A');

    // Company B and _setup must be completely untouched
    expect(await fs.promises.readFile(path.join(companyBReceiptDir, 'b.pdf'), 'utf8')).toBe(
      'COMPANY-B-RECEIPT'
    );
    expect(await fs.promises.readFile(path.join(setupBrandingDir, 'setup.png'), 'utf8')).toBe(
      'SETUP-ASSET'
    );
  });

  it('rolls back cleanly to original files when promotion fails mid-way', async () => {
    const companyAReceiptDir = path.join(storageRoot, 'receipts', COMPANY_ID);
    const companyABrandingDir = path.join(storageRoot, 'branding', COMPANY_ID);
    await fs.promises.mkdir(companyAReceiptDir, { recursive: true });
    await fs.promises.mkdir(companyABrandingDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyAReceiptDir, 'orig.pdf'), 'ORIGINAL-RECEIPT');
    await fs.promises.writeFile(path.join(companyABrandingDir, 'orig.png'), 'ORIGINAL-LOGO');

    const newReceipt = Buffer.from('NEW-RECEIPT');
    const newLogo = Buffer.from('NEW-LOGO');
    const stager = await StagedCompanyFileRestore.stageFiles({
      companyId: COMPANY_ID,
      restoreId: crypto.randomUUID(),
      files: [
        {
          sourceArea: 'receipts',
          fileName: 'new.pdf',
          archivePath: `files/receipts/${COMPANY_ID}/new.pdf`,
          sha256: sha256Hex(newReceipt),
          byteLength: newReceipt.length,
          content: newReceipt,
        },
        {
          sourceArea: 'branding',
          fileName: 'new.png',
          archivePath: `files/branding/${COMPANY_ID}/new.png`,
          sha256: sha256Hex(newLogo),
          byteLength: newLogo.length,
          content: newLogo,
        },
      ],
      storageConfig: { storageRoot },
    });

    await expect(
      stager.promoteStagedFiles({
        onBeforePromoteArea: (area) => {
          if (area === 'branding') {
            throw new Error('Simulated disk error after receipts promoted');
          }
        },
      })
    ).rejects.toBeInstanceOf(RestoreFileError);

    await stager.cleanup();

    // Original files MUST be restored intact
    expect(await fs.promises.readFile(path.join(companyAReceiptDir, 'orig.pdf'), 'utf8')).toBe(
      'ORIGINAL-RECEIPT'
    );
    expect(fs.existsSync(path.join(companyAReceiptDir, 'new.pdf'))).toBe(false);
    expect(await fs.promises.readFile(path.join(companyABrandingDir, 'orig.png'), 'utf8')).toBe(
      'ORIGINAL-LOGO'
    );
  });

  it('preserves rollback snapshot when rollback rename fails with EBUSY, refuses cleanup deletion, and retries cleanly once cleared (CRITICAL-2)', async () => {
    const companyAReceiptDir = path.join(storageRoot, 'receipts', COMPANY_ID);
    await fs.promises.mkdir(companyAReceiptDir, { recursive: true });
    await fs.promises.writeFile(path.join(companyAReceiptDir, 'orig.pdf'), 'ORIGINAL-RECEIPT');

    const newReceipt = Buffer.from('NEW-RECEIPT');
    const stager = await StagedCompanyFileRestore.stageFiles({
      companyId: COMPANY_ID,
      restoreId: crypto.randomUUID(),
      files: [
        {
          sourceArea: 'receipts',
          fileName: 'new.pdf',
          archivePath: `files/receipts/${COMPANY_ID}/new.pdf`,
          sha256: sha256Hex(newReceipt),
          byteLength: newReceipt.length,
          content: newReceipt,
        },
      ],
      storageConfig: { storageRoot },
    });

    await stager.promoteStagedFiles();
    const journalPaths = stager.getJournalPaths();

    // Inject EBUSY on rollback rename(rollbackDir, liveDir)
    const realRename = fs.promises.rename.bind(fs.promises);
    const renameSpy = async (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(src) === journalPaths.rollbackDirs.receipts && String(dest) === companyAReceiptDir) {
        const err = new Error('Resource busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      return await realRename(src, dest);
    };
    const origRename = fs.promises.rename;
    fs.promises.rename = renameSpy as typeof fs.promises.rename;

    try {
      await expect(stager.rollbackPromotedFiles()).rejects.toMatchObject({ code: 'ROLLBACK_FAILED' });

      // cleanup() MUST refuse to delete the rollback snapshot after an unrecovered failure!
      expect(stager.hasPendingRecovery()).toBe(true);
      await stager.cleanup();
      expect(fs.existsSync(path.join(journalPaths.rollbackDirs.receipts, 'orig.pdf'))).toBe(true);
      // And live dir was NOT destroyed when rename failed!
      expect(fs.existsSync(path.join(companyAReceiptDir, 'new.pdf'))).toBe(true);
    } finally {
      fs.promises.rename = origRename;
    }

    // Retry rollback once EBUSY clears -> MUST succeed because rolledBack was NOT prematurely set!
    await stager.rollbackPromotedFiles();
    expect(await fs.promises.readFile(path.join(companyAReceiptDir, 'orig.pdf'), 'utf8')).toBe(
      'ORIGINAL-RECEIPT'
    );
    await stager.cleanup({ force: true });
  });

  it('rejects privileged promoteStagedFiles testHooks whenever NODE_ENV !== "test" (HIGH-4)', async () => {
    const buf = Buffer.from('DATA');
    const stager = await StagedCompanyFileRestore.stageFiles({
      companyId: COMPANY_ID,
      restoreId: crypto.randomUUID(),
      files: [
        {
          sourceArea: 'receipts',
          fileName: 'ok.pdf',
          archivePath: `files/receipts/${COMPANY_ID}/ok.pdf`,
          sha256: sha256Hex(buf),
          byteLength: buf.length,
          content: buf,
        },
      ],
      storageConfig: { storageRoot },
    });

    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(
        stager.promoteStagedFiles({
          onBeforePromoteArea: () => undefined,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED_TEST_HOOK', statusCode: 403 });
    } finally {
      process.env.NODE_ENV = origEnv;
      await stager.cleanup({ force: true });
    }
  });

  it('rejects path traversal filenames, SHA-256 mismatch, and symlink targets', async () => {
    const buf = Buffer.from('DATA');

    await expect(
      StagedCompanyFileRestore.stageFiles({
        companyId: COMPANY_ID,
        restoreId: crypto.randomUUID(),
        files: [
          {
            sourceArea: 'receipts',
            fileName: '../escape.pdf',
            archivePath: `files/receipts/${COMPANY_ID}/../escape.pdf`,
            sha256: sha256Hex(buf),
            byteLength: buf.length,
            content: buf,
          },
        ],
        storageConfig: { storageRoot },
      })
    ).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' });

    await expect(
      StagedCompanyFileRestore.stageFiles({
        companyId: COMPANY_ID,
        restoreId: crypto.randomUUID(),
        files: [
          {
            sourceArea: 'receipts',
            fileName: 'badhash.pdf',
            archivePath: `files/receipts/${COMPANY_ID}/badhash.pdf`,
            sha256: '0'.repeat(64),
            byteLength: buf.length,
            content: buf,
          },
        ],
        storageConfig: { storageRoot },
      })
    ).rejects.toMatchObject({ code: 'FILE_HASH_MISMATCH' });

    // Symlinked live company receipt dir (NTFS junction on Windows, dir symlink on POSIX) -> must be rejected
    const outsideDir = path.join(storageRoot, 'outside');
    await fs.promises.mkdir(outsideDir, { recursive: true });
    await fs.promises.mkdir(path.join(storageRoot, 'receipts'), { recursive: true });
    await fs.promises.symlink(
      outsideDir,
      path.join(storageRoot, 'receipts', COMPANY_ID),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    await expect(
      StagedCompanyFileRestore.stageFiles({
        companyId: COMPANY_ID,
        restoreId: crypto.randomUUID(),
        files: [
          {
            sourceArea: 'receipts',
            fileName: 'ok.pdf',
            archivePath: `files/receipts/${COMPANY_ID}/ok.pdf`,
            sha256: sha256Hex(buf),
            byteLength: buf.length,
            content: buf,
          },
        ],
        storageConfig: { storageRoot },
      })
    ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' });
  });
});
