import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRANDING_ASSETS_SETTING_KEY,
  DOCUMENT_BRANDING_SNAPSHOT_PREFIX,
} from '../../src/shared/branding.js';
import { createApp } from '../../src/server/app.js';
import { HealthController } from '../../src/server/controllers/health.controller.js';
import { BackupCryptoService, BackupScryptParams } from '../../src/server/security/backup-crypto.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import {
  BackupService,
  computeCompanyStateWatermarkInTx,
} from '../../src/server/services/backup.service.js';
import { BackupStorageService } from '../../src/server/services/backup-storage.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  RestoreFileError,
  StagedCompanyFileRestore,
} from '../../src/server/services/restore-file.service.js';
import {
  RestoreJournalError,
  RestoreJournalRecord,
  RestoreJournalService,
  buildExpectedRestoreAreaPaths,
  validateJournalRecord,
} from '../../src/server/services/restore-journal.service.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import {
  RestoreValidationError,
  RestoreValidatorService,
} from '../../src/server/services/restore-validator.service.js';
import {
  RestoreService,
  sanitizeErrorMessage,
} from '../../src/server/services/restore.service.js';
import { AuditService, sanitizeSensitiveText } from '../../src/server/services/audit.service.js';
import { requireFileSymlinkCapability } from '../helpers/symlink-capability.js';

const FAST_KDF: BackupScryptParams = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Followup-Remediation-Pass-2026!';
const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const RESTORE_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_RESTORE_ID = '55555555-5555-4555-8555-555555555555';
const ACTIVE_ASSET_ID = '66666666-6666-4666-8666-666666666666';
const ARCHIVED_ASSET_ID = '77777777-7777-4777-8777-777777777777';
const PENDING_ASSET_ID = '88888888-8888-4888-8888-888888888888';
const REJECTED_ASSET_ID = '99999999-9999-4999-8999-999999999999';
const AUDIT_ARCHIVED_ASSET_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW_ISO = '2026-12-23T00:00:00.000Z';

const VALID_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload-bytes'),
]);

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function writeTestArchive(params: {
  dir: string;
  companyId?: string;
  rowsByModel?: Record<string, Record<string, unknown>[]>;
  extraFiles?: Array<{ path: string; content: Buffer }>;
}): Promise<string> {
  const companyId = params.companyId ?? COMPANY_ID;
  const archivePath = path.join(params.dir, `archive-${crypto.randomUUID()}.coreerp-backup`);
  const rowsByModel = params.rowsByModel ?? {};

  await BackupCryptoService.writeEncryptedArchive({
    outputPath: archivePath,
    passphrase: PASSPHRASE,
    metadata: {
      backupId: crypto.randomUUID(),
      companyId,
      companyCode: 'ACME',
      companyName: 'Acme Corp',
      createdAt: NOW_ISO,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
      encryptionMode: 'PASSPHRASE',
      exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
      excludedGlobalModels: ['SystemSetting'],
      bankSecretCount: 0,
      kdfParamsOverride: FAST_KDF,
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        let rows = rowsByModel[desc.modelName];
        if (!rows) {
          if (desc.modelName === 'Company') {
            rows = [
              {
                id: companyId,
                code: 'ACME',
                name: 'Acme Corp',
                currency: 'USD',
                timezone: 'UTC',
                isConfigured: true,
                country: 'US',
                fiscalYearStartMonth: 1,
                defaultDocumentLanguage: 'EN',
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              },
            ];
          } else if (desc.modelName === 'User') {
            rows = [
              {
                id: SUPER_ADMIN_ID,
                companyId,
                email: 'super@acme.test',
                fullName: 'Super Admin',
                passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
                role: 'SUPER_ADMIN',
                isActive: true,
                tokenVersion: 1,
                failedLoginAttempts: 0,
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              },
            ];
          } else {
            rows = [];
          }
        }
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(
            rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
            'utf8'
          ),
          rowCount: rows.length,
        });
      }

      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(JSON.stringify({ version: 1, companyId, secrets: {} }), 'utf8'),
      });

      for (const f of params.extraFiles ?? []) {
        await writer.writeBufferEntry({
          path: f.path,
          kind: 'file',
          content: f.content,
        });
      }
    },
  });

  return archivePath;
}

function makeBrandingBundle(params: {
  assetId: string;
  companyId?: string;
  status: string;
  mimeType?: string;
  ext?: string;
  binary?: Buffer;
  includeFallbackPng?: boolean;
  fallbackBytes?: Buffer;
  metaOverrides?: Record<string, unknown>;
}) {
  const companyId = params.companyId ?? COMPANY_ID;
  const mimeType = params.mimeType ?? 'image/png';
  const ext = params.ext ?? 'png';
  const binary = params.binary ?? Buffer.concat([VALID_PNG_BYTES, Buffer.from(params.assetId)]);
  const sha = sha256Hex(binary);

  const metaObj: Record<string, unknown> = {
    id: params.assetId,
    companyId,
    slot: 'logo',
    status: params.status,
    mimeType,
    storageKey: `${params.assetId}.${ext}`,
    sha256Hash: sha,
    fileSizeBytes: binary.byteLength,
    ...(params.includeFallbackPng ? { fallbackPngKey: `${params.assetId}.fallback.png` } : {}),
    ...(params.metaOverrides ?? {}),
  };

  const files: Array<{ path: string; content: Buffer }> = [
    {
      path: `files/branding/${companyId}/${params.assetId}.${ext}`,
      content: binary,
    },
    {
      path: `files/branding/${companyId}/${params.assetId}.meta.json`,
      content: Buffer.from(JSON.stringify(metaObj), 'utf8'),
    },
  ];
  if (params.includeFallbackPng) {
    files.push({
      path: `files/branding/${companyId}/${params.assetId}.fallback.png`,
      content: params.fallbackBytes ?? VALID_PNG_BYTES,
    });
  }
  return { metaObj, sha, byteLength: binary.byteLength, files };
}

function buildMockAccountingTx(overrides?: Partial<Record<string, unknown[]>>): Prisma.TransactionClient {
  const defaults: Record<string, unknown[]> = {
    accountGroup: [{ id: 'g1', code: '1000', parentGroupId: null }],
    accountLedger: [
      { id: 'l1', name: 'Cash', groupId: 'g1', employeeId: null },
      { id: 'l2', name: 'Sales', groupId: 'g1', employeeId: null },
    ],
    companyBankAccount: [{ id: 'b1', ledgerId: 'l1' }],
    journalEntry: [],
    journalLine: [],
    customer: [{ id: 'c1', code: 'CUST-1', receivableLedgerId: 'l1' }],
    invoice: [],
    invoiceLine: [],
    customerReceipt: [],
    receiptAllocation: [],
    employee: [],
    payslip: [],
    expenseClaim: [],
    paymentVoucher: [],
    paymentVoucherLine: [],
    documentNumberSequence: [],
    ...overrides,
  };
  const tx: Record<string, unknown> = {};
  for (const [delegate, rows] of Object.entries(defaults)) {
    tx[delegate] = { findMany: vi.fn().mockResolvedValue(rows) };
  }
  return tx as unknown as Prisma.TransactionClient;
}

describe('Phase 11C Part 1 Follow-up Security Remediation (8 Findings)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11c-followup-'));
    RestoreReconcilerService.resetStartupStateForTesting();
  });

  afterEach(async () => {
    RestoreReconcilerService.resetStartupStateForTesting();
    vi.restoreAllMocks();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  describe('HIGH-1: Branding asset restore compatibility', () => {
    it('accepts ACTIVE, ARCHIVED (DOC_BRANDING_SNAPSHOT & AuditLog), PENDING_APPROVAL, and REJECTED branding assets with valid fallback PNG', async () => {
      const active = makeBrandingBundle({ assetId: ACTIVE_ASSET_ID, status: 'ACTIVE' });
      const archived = makeBrandingBundle({
        assetId: ARCHIVED_ASSET_ID,
        status: 'ARCHIVED',
        mimeType: 'image/webp',
        ext: 'webp',
        binary: Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 fake-webp-payload'),
        includeFallbackPng: true,
      });
      const pending = makeBrandingBundle({ assetId: PENDING_ASSET_ID, status: 'PENDING_APPROVAL' });
      const rejected = makeBrandingBundle({ assetId: REJECTED_ASSET_ID, status: 'REJECTED' });
      const auditArchived = makeBrandingBundle({
        assetId: AUDIT_ARCHIVED_ASSET_ID,
        status: 'ARCHIVED',
      });

      const archivePath = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          CompanySetting: [
            {
              id: '00000000-0000-4000-8000-000000000001',
              companyId: COMPANY_ID,
              key: BRANDING_ASSETS_SETTING_KEY,
              value: JSON.stringify({ logo: active.metaObj }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
            {
              id: '00000000-0000-4000-8000-000000000002',
              companyId: COMPANY_ID,
              key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-1`,
              value: JSON.stringify({ logoAssetId: ARCHIVED_ASSET_ID }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
          CompanySettingsChangeRequest: [
            {
              id: '00000000-0000-4000-8000-000000000011',
              companyId: COMPANY_ID,
              status: 'PENDING',
              payload: {
                type: 'COMPANY_BRANDING_ASSET',
                operation: 'UPLOAD',
                asset: pending.metaObj,
              },
              requestedById: SUPER_ADMIN_ID,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
            {
              id: '00000000-0000-4000-8000-000000000012',
              companyId: COMPANY_ID,
              status: 'REJECTED',
              payload: {
                type: 'COMPANY_BRANDING_ASSET',
                operation: 'UPLOAD',
                asset: rejected.metaObj,
              },
              requestedById: SUPER_ADMIN_ID,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
          AuditLog: [
            {
              id: '00000000-0000-4000-8000-000000000021',
              companyId: COMPANY_ID,
              userId: SUPER_ADMIN_ID,
              action: 'BRANDING_ASSET_UPLOADED',
              entity: 'CompanyBrandingAsset',
              entityId: AUDIT_ARCHIVED_ASSET_ID,
              severity: 'INFO',
              details: JSON.stringify({ assetId: AUDIT_ARCHIVED_ASSET_ID }),
              createdAt: NOW_ISO,
            },
          ],
        },
        extraFiles: [
          ...active.files,
          ...archived.files,
          ...pending.files,
          ...rejected.files,
          ...auditArchived.files,
        ],
      });

      const summary = await RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_ID,
      });
      expect(summary.valid).toBe(true);
      expect(summary.fileCount).toBe(11);
    });

    it('continues rejecting genuinely unreferenced branding files, companyId mismatch, tampered sha256, and invalid fallback PNG', async () => {
      const orphanArchive = await writeTestArchive({
        dir: tempDir,
        extraFiles: [
          {
            path: `files/branding/${COMPANY_ID}/orphan-unreferenced.png`,
            content: VALID_PNG_BYTES,
          },
        ],
      });
      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath: orphanArchive,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_ID,
        })
      ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });

      // Company ownership mismatch in metadata
      const crossCo = makeBrandingBundle({
        assetId: PENDING_ASSET_ID,
        status: 'PENDING_APPROVAL',
        metaOverrides: { companyId: COMPANY_B_ID },
      });
      const crossCoArchive = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          CompanySettingsChangeRequest: [
            {
              id: '00000000-0000-4000-8000-000000000031',
              companyId: COMPANY_ID,
              status: 'PENDING',
              payload: {
                type: 'COMPANY_BRANDING_ASSET',
                operation: 'UPLOAD',
                asset: { ...crossCo.metaObj, companyId: COMPANY_ID },
              },
              requestedById: SUPER_ADMIN_ID,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
        },
        extraFiles: crossCo.files,
      });
      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath: crossCoArchive,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_ID,
        })
      ).rejects.toMatchObject({ code: 'COMPANY_ISOLATION_VIOLATION', statusCode: 403 });

      // Tampered binary SHA-256 mismatch
      const badSha = makeBrandingBundle({
        assetId: ARCHIVED_ASSET_ID,
        status: 'ARCHIVED',
      });
      badSha.files[0].content = Buffer.from('TAMPERED-BYTES');
      const badShaArchive = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          CompanySetting: [
            {
              id: '00000000-0000-4000-8000-000000000032',
              companyId: COMPANY_ID,
              key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-tampered`,
              value: JSON.stringify({ logoAssetId: ARCHIVED_ASSET_ID }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
        },
        extraFiles: badSha.files,
      });
      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath: badShaArchive,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_ID,
        })
      ).rejects.toMatchObject({ code: 'FILE_HASH_MISMATCH', statusCode: 422 });

      // Corrupt fallback PNG magic bytes
      const badFallback = makeBrandingBundle({
        assetId: ARCHIVED_ASSET_ID,
        status: 'ARCHIVED',
        mimeType: 'image/webp',
        ext: 'webp',
        binary: Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 fake-webp-payload'),
        includeFallbackPng: true,
        fallbackBytes: Buffer.from('NOT-A-PNG-FILE'),
      });
      const badFallbackArchive = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          CompanySetting: [
            {
              id: '00000000-0000-4000-8000-000000000033',
              companyId: COMPANY_ID,
              key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-badfb`,
              value: JSON.stringify({ logoAssetId: ARCHIVED_ASSET_ID }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
        },
        extraFiles: badFallback.files,
      });
      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath: badFallbackArchive,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_ID,
        })
      ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });
    });

    it('Phase 11D: accepts filename-only branding storageKey across jpg/png/webp, all 4 slots, and all 4 validation sources, while rejecting company-prefixed, traversal, wrong-id, wrong-ext, and receipt filename-only keys', async () => {
      const jpgMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
      const webpMagic = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 fake-webp-payload');

      const logoId = 'bbbbbbbb-bbbb-4bbb-8bbb-111111111111';
      const sealId = 'bbbbbbbb-bbbb-4bbb-8bbb-222222222222';
      const sigId = 'bbbbbbbb-bbbb-4bbb-8bbb-333333333333';
      const qrId = 'bbbbbbbb-bbbb-4bbb-8bbb-444444444444';
      const snapId = 'bbbbbbbb-bbbb-4bbb-8bbb-555555555555';
      const reqId = 'bbbbbbbb-bbbb-4bbb-8bbb-666666666666';
      const auditId = 'bbbbbbbb-bbbb-4bbb-8bbb-777777777777';

      const logoJpg = makeBrandingBundle({
        assetId: logoId,
        status: 'ACTIVE',
        mimeType: 'image/jpeg',
        ext: 'jpg',
        binary: Buffer.concat([jpgMagic, Buffer.from(logoId)]),
        metaOverrides: { slot: 'logo' },
      });
      const sealPng = makeBrandingBundle({
        assetId: sealId,
        status: 'ACTIVE',
        mimeType: 'image/png',
        ext: 'png',
        metaOverrides: { slot: 'seal' },
      });
      const sigWebp = makeBrandingBundle({
        assetId: sigId,
        status: 'ACTIVE',
        mimeType: 'image/webp',
        ext: 'webp',
        binary: webpMagic,
        includeFallbackPng: true,
        metaOverrides: { slot: 'signature' },
      });
      const qrJpg = makeBrandingBundle({
        assetId: qrId,
        status: 'ACTIVE',
        mimeType: 'image/jpeg',
        ext: 'jpg',
        binary: Buffer.concat([jpgMagic, Buffer.from(qrId)]),
        metaOverrides: { slot: 'paymentQr' },
      });
      const snapAsset = makeBrandingBundle({
        assetId: snapId,
        status: 'ARCHIVED',
        mimeType: 'image/jpeg',
        ext: 'jpg',
        binary: Buffer.concat([jpgMagic, Buffer.from(snapId)]),
      });
      const reqAsset = makeBrandingBundle({
        assetId: reqId,
        status: 'PENDING_APPROVAL',
        mimeType: 'image/webp',
        ext: 'webp',
        binary: webpMagic,
        includeFallbackPng: true,
      });
      const auditAsset = makeBrandingBundle({
        assetId: auditId,
        status: 'ARCHIVED',
        mimeType: 'image/png',
        ext: 'png',
      });

      // Positive matrix: all 4 slots + jpg/png/webp + all 4 validation sources
      const validArchive = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          CompanySetting: [
            {
              id: '00000000-0000-4000-8000-000000000101',
              companyId: COMPANY_ID,
              key: BRANDING_ASSETS_SETTING_KEY,
              value: JSON.stringify({
                logo: logoJpg.metaObj,
                seal: sealPng.metaObj,
                signature: sigWebp.metaObj,
                paymentQr: qrJpg.metaObj,
              }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
            {
              id: '00000000-0000-4000-8000-000000000102',
              companyId: COMPANY_ID,
              key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-11d`,
              value: JSON.stringify({ logoAssetId: snapId }),
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
          CompanySettingsChangeRequest: [
            {
              id: '00000000-0000-4000-8000-000000000111',
              companyId: COMPANY_ID,
              status: 'PENDING',
              payload: {
                type: 'COMPANY_BRANDING_ASSET',
                operation: 'UPLOAD',
                asset: reqAsset.metaObj,
              },
              requestedById: SUPER_ADMIN_ID,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ],
          AuditLog: [
            {
              id: '00000000-0000-4000-8000-000000000121',
              companyId: COMPANY_ID,
              userId: SUPER_ADMIN_ID,
              action: 'BRANDING_ASSET_UPLOADED',
              entity: 'CompanyBrandingAsset',
              entityId: auditId,
              severity: 'INFO',
              details: JSON.stringify({ assetId: auditId }),
              createdAt: NOW_ISO,
            },
          ],
        },
        extraFiles: [
          ...logoJpg.files,
          ...sealPng.files,
          ...sigWebp.files,
          ...qrJpg.files,
          ...snapAsset.files,
          ...reqAsset.files,
          ...auditAsset.files,
        ],
      });

      const validSummary = await RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: validArchive,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_ID,
      });
      expect(validSummary.valid).toBe(true);
      expect(validSummary.fileCount).toBe(16);

      // Negative matrix for branding metadata storageKey
      const invalidStorageKeys = [
        `${COMPANY_ID}/${logoId}.jpg`, // company-prefixed (previously accepted bug)
        `../${logoId}.jpg`, // parent path traversal
        `${COMPANY_ID}/../${logoId}.jpg`, // nested path traversal
        `${sealId}.jpg`, // wrong asset ID
        `${logoId}.png`, // wrong extension for image/jpeg
      ];

      for (const badKey of invalidStorageKeys) {
        const badLogo = makeBrandingBundle({
          assetId: logoId,
          status: 'ACTIVE',
          mimeType: 'image/jpeg',
          ext: 'jpg',
          binary: Buffer.concat([jpgMagic, Buffer.from(logoId)]),
          metaOverrides: { storageKey: badKey },
        });
        const badArchive = await writeTestArchive({
          dir: tempDir,
          rowsByModel: {
            CompanySetting: [
              {
                id: '00000000-0000-4000-8000-000000000131',
                companyId: COMPANY_ID,
                key: BRANDING_ASSETS_SETTING_KEY,
                value: JSON.stringify({ logo: badLogo.metaObj }),
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              },
            ],
          },
          extraFiles: badLogo.files,
        });
        await expect(
          RestoreValidatorService.validateArchiveSummaryOnly({
            archivePath: badArchive,
            passphrase: PASSPHRASE,
            expectedCompanyId: COMPANY_ID,
          })
        ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });
      }

      // Strict source (DOC_BRANDING_SNAPSHOT) must reject company-prefixed and missing storageKey
      for (const strictOverride of [{ storageKey: `${COMPANY_ID}/${snapId}.jpg` }, { storageKey: undefined }]) {
        const badSnap = makeBrandingBundle({
          assetId: snapId,
          status: 'ARCHIVED',
          mimeType: 'image/jpeg',
          ext: 'jpg',
          binary: Buffer.concat([jpgMagic, Buffer.from(snapId)]),
          metaOverrides: strictOverride,
        });
        const badSnapArchive = await writeTestArchive({
          dir: tempDir,
          rowsByModel: {
            CompanySetting: [
              {
                id: '00000000-0000-4000-8000-000000000141',
                companyId: COMPANY_ID,
                key: `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-bad-key`,
                value: JSON.stringify({ logoAssetId: snapId }),
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
              },
            ],
          },
          extraFiles: badSnap.files,
        });
        await expect(
          RestoreValidatorService.validateArchiveSummaryOnly({
            archivePath: badSnapArchive,
            passphrase: PASSPHRASE,
            expectedCompanyId: COMPANY_ID,
          })
        ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 422 });
      }

      // Preserve ExpenseClaimAttachment company-prefixed storageKey enforcement
      const receiptBytes = Buffer.from('PDF-BYTES-11D');
      const receiptArchive = await writeTestArchive({
        dir: tempDir,
        rowsByModel: {
          ExpenseClaimAttachment: [
            {
              id: '00000000-0000-4000-8000-000000000151',
              claimId: null,
              companyId: COMPANY_ID,
              fileName: 'receipt-11d.pdf',
              storageKey: 'receipt-11d.pdf', // missing required `${companyId}/` prefix
              mimeType: 'application/pdf',
              fileSizeBytes: receiptBytes.byteLength,
              sha256Hash: sha256Hex(receiptBytes),
              uploadedByUserId: SUPER_ADMIN_ID,
              createdAt: NOW_ISO,
            },
          ],
        },
        extraFiles: [
          {
            path: `files/receipts/${COMPANY_ID}/receipt-11d.pdf`,
            content: receiptBytes,
          },
        ],
      });
      await expect(
        RestoreValidatorService.validateArchiveSummaryOnly({
          archivePath: receiptArchive,
          passphrase: PASSPHRASE,
          expectedCompanyId: COMPANY_ID,
        })
      ).rejects.toMatchObject({ code: 'INVALID_FILE_REFERENCE', statusCode: 400 });
    });
  });

  describe('HIGH-2: Fail-closed startup reconciliation readiness gate', () => {
    it('blocks business routes and /api/ready (503) while DB is unavailable, retries cleanly when DB recovers, fires onReady once, and serializes concurrent retries', async () => {
      let dbUp = false;
      let onReadyCount = 0;
      let reconcileCalls = 0;

      const fakeDb = {
        $queryRawUnsafe: vi.fn(async () => {
          if (!dbUp) {
            throw new Error('ECONNREFUSED 127.0.0.1:5432');
          }
          return [{ ok: 1 }];
        }),
        auditLog: {
          findFirst: vi.fn().mockResolvedValue(null),
        },
      } as unknown as PrismaClient;

      vi.spyOn(RestoreReconcilerService, 'reconcilePendingRestores').mockImplementation(async () => {
        reconcileCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          scannedCount: 0,
          reconciledCount: 0,
          failedCount: 0,
          corruptJournalCount: 0,
          outcomes: [],
          corruptEntries: [],
          completedAt: new Date().toISOString(),
        };
      });

      const initialStatus = await RestoreReconcilerService.startStartupLifecycle({
        prismaClient: fakeDb,
        storageConfig: { storageRoot: tempDir },
        retryIntervalMs: 0,
        checkDbHealth: async () =>
          dbUp
            ? { status: 'connected', latencyMs: 1 }
            : { status: 'disconnected', error: 'Connection refused' },
        onReady: () => {
          onReadyCount += 1;
        },
      });

      expect(initialStatus.ready).toBe(false);
      expect(initialStatus.state).toBe('DB_UNAVAILABLE');
      expect(onReadyCount).toBe(0);

      // Start real Express app to verify HTTP gate behavior
      const app = createApp();
      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        // /api/health always stays accessible
        const healthRes = await fetch(`${baseUrl}/api/health`);
        expect(healthRes.status).toBe(200);

        // Business route MUST return 503 while DB is unavailable / reconciliation pending
        const blockedRes = await fetch(`${baseUrl}/api/setup/status`);
        expect(blockedRes.status).toBe(503);
        const blockedBody = (await blockedRes.json()) as { error: { code: string } };
        expect(blockedBody.error.code).toBe('RESTORE_RECONCILIATION_PENDING');

        // /api/ready MUST return 503 via HealthController.executeReadiness
        let readyStatus = 0;
        let readyPayload: Record<string, unknown> | null = null;
        await HealthController.executeReadiness(
          {} as never,
          {
            status(code: number) {
              readyStatus = code;
              return this;
            },
            json(payload: Record<string, unknown>) {
              readyPayload = payload;
            },
          } as never,
          { client: fakeDb, skipPortCheck: true, storageConfig: { storageRoot: tempDir } }
        );
        expect(readyStatus).toBe(503);
        expect((readyPayload as { status?: string } | null)?.status).toBe('not_ready');

        // DB comes online -> concurrent retries must share a single serialized reconciliation call
        dbUp = true;
        const [r1, r2, r3] = await Promise.all([
          RestoreReconcilerService.runStartupReconciliationAttempt({
            prismaClient: fakeDb,
            storageConfig: { storageRoot: tempDir },
          }),
          RestoreReconcilerService.runStartupReconciliationAttempt({
            prismaClient: fakeDb,
            storageConfig: { storageRoot: tempDir },
          }),
          RestoreReconcilerService.runStartupReconciliationAttempt({
            prismaClient: fakeDb,
            storageConfig: { storageRoot: tempDir },
          }),
        ]);

        expect(reconcileCalls).toBe(1);
        expect(r1.ready).toBe(true);
        expect(r2.ready).toBe(true);
        expect(r3.ready).toBe(true);
        expect(onReadyCount).toBe(1);

        // /api/ready now returns 200
        await HealthController.executeReadiness(
          {} as never,
          {
            status(code: number) {
              readyStatus = code;
              return this;
            },
            json(payload: Record<string, unknown>) {
              readyPayload = payload;
            },
          } as never,
          { client: fakeDb, skipPortCheck: true, storageConfig: { storageRoot: tempDir } }
        );
        expect(readyStatus).toBe(200);
        expect((readyPayload as { status?: string } | null)?.status).toBe('ready');

        // Corrupt journal appearing on disk blocks /api/ready even after startup succeeded
        const journalDir = RestoreJournalService.getJournalDir({ storageRoot: tempDir });
        await fs.promises.mkdir(journalDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(journalDir, `${RESTORE_ID}.json`),
          '{corrupt-json',
          'utf8'
        );

        await HealthController.executeReadiness(
          {} as never,
          {
            status(code: number) {
              readyStatus = code;
              return this;
            },
            json(payload: Record<string, unknown>) {
              readyPayload = payload;
            },
          } as never,
          { client: fakeDb, skipPortCheck: true, storageConfig: { storageRoot: tempDir } }
        );
        expect(readyStatus).toBe(503);
        expect(
          (readyPayload as { checks?: { restoreReconciliation?: { status?: string } } } | null)
            ?.checks?.restoreReconciliation?.status
        ).toBe('blocked');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('keeps /api/ready and business routes blocked (503 RESTORE_RECONCILIATION_BLOCKED) when a corrupt journal exists at boot', async () => {
      const journalDir = RestoreJournalService.getJournalDir({ storageRoot: tempDir });
      await fs.promises.mkdir(journalDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(journalDir, `${RESTORE_ID}.json`),
        '{not-valid-json',
        'utf8'
      );

      let onReadyCount = 0;
      const fakeDb = {
        $queryRawUnsafe: vi.fn().mockResolvedValue([{ ok: 1 }]),
        auditLog: { findFirst: vi.fn().mockResolvedValue(null) },
      } as unknown as PrismaClient;

      const status = await RestoreReconcilerService.startStartupLifecycle({
        prismaClient: fakeDb,
        storageConfig: { storageRoot: tempDir },
        retryIntervalMs: 0,
        checkDbHealth: async () => ({ status: 'connected', latencyMs: 1 }),
        onReady: () => {
          onReadyCount += 1;
        },
      });

      expect(status.ready).toBe(false);
      expect(status.state).toBe('BLOCKED');
      expect(status.corruptJournalCount).toBeGreaterThanOrEqual(1);
      expect(onReadyCount).toBe(0);

      const app = createApp();
      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        const blockedRes = await fetch(`${baseUrl}/api/setup/status`);
        expect(blockedRes.status).toBe(503);
        const body = (await blockedRes.json()) as { error: { code: string } };
        expect(body.error.code).toBe('RESTORE_RECONCILIATION_BLOCKED');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('MEDIUM-1: Unified company-file watermark filtering & symlink rejection', () => {
    function buildEmptyWatermarkTx(): Prisma.TransactionClient {
      const emptyTx = {} as Record<string, unknown>;
      for (const desc of BACKUP_COMPANY_MODELS) {
        emptyTx[desc.delegateName] = {
          findMany: vi.fn().mockResolvedValue(
            desc.modelName === 'Company'
              ? [{ id: COMPANY_ID, code: 'ACME', name: 'Acme Corp', updatedAt: new Date(NOW_ISO) }]
              : []
          ),
        };
      }
      return emptyTx as unknown as Prisma.TransactionClient;
    }

    it('ignores dotfiles, underscore-prefixed files, and unsafe names identically in both watermark and backup collection', async () => {
      const dirs = BackupStorageService.getCompanyStorageDirs(COMPANY_ID, {
        storageRoot: tempDir,
      });
      const typedTx = buildEmptyWatermarkTx();

      await fs.promises.mkdir(dirs.companyReceiptsDir, { recursive: true });
      await fs.promises.mkdir(dirs.companyBrandingDir, { recursive: true });
      await fs.promises.writeFile(path.join(dirs.companyReceiptsDir, 'valid-receipt.pdf'), 'PDF');
      const baseWm = await computeCompanyStateWatermarkInTx(typedTx, COMPANY_ID, {
        storageRoot: tempDir,
      });

      // Adding dotfiles, underscore files, and unsafe filenames must NOT change watermark
      await fs.promises.writeFile(path.join(dirs.companyReceiptsDir, '.DS_Store'), 'junk');
      await fs.promises.writeFile(path.join(dirs.companyReceiptsDir, '_tmp.upload'), 'tmp');
      await fs.promises.writeFile(path.join(dirs.companyBrandingDir, 'bad name!.png'), 'bad');
      const afterNoiseWm = await computeCompanyStateWatermarkInTx(typedTx, COMPANY_ID, {
        storageRoot: tempDir,
      });
      expect(afterNoiseWm.filesDigest).toBe(baseWm.filesDigest);
    });

    it('rejects symlinks inside company receipts dir during watermark calculation', async (ctx) => {
      requireFileSymlinkCapability(ctx, 'phase11c watermark symlink rejection');
      const dirs = BackupStorageService.getCompanyStorageDirs(COMPANY_ID, {
        storageRoot: tempDir,
      });
      const typedTx = buildEmptyWatermarkTx();

      await fs.promises.mkdir(dirs.companyReceiptsDir, { recursive: true });
      await fs.promises.mkdir(dirs.companyBrandingDir, { recursive: true });

      // Adding a symlink inside receipts dir MUST fail closed with SYMLINK_REJECTED
      const outsideFile = path.join(tempDir, 'outside.txt');
      await fs.promises.writeFile(outsideFile, 'secret');
      await fs.promises.symlink(outsideFile, path.join(dirs.companyReceiptsDir, 'evil.pdf'));

      await expect(
        computeCompanyStateWatermarkInTx(typedTx, COMPANY_ID, { storageRoot: tempDir })
      ).rejects.toMatchObject({ code: 'SYMLINK_REJECTED' });
    });
  });

  describe('MEDIUM-2: Ambiguous PostgreSQL COMMIT outcome witness verification', () => {
    it('preserves journal & staged files and throws FILE_PROMOTION_PENDING_RECOVERY when $transaction rejects after commit witness exists', async () => {
      const archivePath = await writeTestArchive({ dir: tempDir });
      let witnessExists = false;

      const makeTx = () => {
        const tx: Record<string, unknown> = {
          $queryRaw: vi.fn(async (query: unknown) => {
            const sqlText =
              typeof query === 'object' && query !== null && 'strings' in query
                ? (query as { strings: string[] }).strings.join(' ')
                : String(query);
            if (sqlText.includes('pg_indexes')) {
              return [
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
              ];
            }
            return [{ acquired: true }];
          }),
          company: { count: vi.fn().mockResolvedValue(0), create: vi.fn().mockResolvedValue({}) },
          user: { count: vi.fn().mockResolvedValue(0), createMany: vi.fn().mockResolvedValue({ count: 1 }) },
          auditLog: {
            create: vi.fn(async () => {
              witnessExists = true;
              return { id: 'witness-1' };
            }),
          },
        };
        for (const desc of BACKUP_COMPANY_MODELS) {
          if (!tx[desc.delegateName]) {
            tx[desc.delegateName] = {
              create: vi.fn().mockResolvedValue({}),
              createMany: vi.fn().mockResolvedValue({ count: 0 }),
              findMany: vi.fn().mockResolvedValue([]),
            };
          } else {
            const d = tx[desc.delegateName] as Record<string, unknown>;
            if (!d.create) d.create = vi.fn().mockResolvedValue({});
            if (!d.createMany) d.createMany = vi.fn().mockResolvedValue({ count: 0 });
            if (!d.findMany) d.findMany = vi.fn().mockResolvedValue([]);
          }
        }
        return tx;
      };

      const fakeDb = {
        company: { count: vi.fn().mockResolvedValue(0) },
        user: { count: vi.fn().mockResolvedValue(0) },
        auditLog: {
          findFirst: vi.fn(async () => (witnessExists ? { id: 'witness-1' } : null)),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
          const tx = makeTx();
          await fn(tx);
          // Simulate socket drop right AFTER PostgreSQL durably committed!
          throw new Error('ECONNRESET: socket hang up after COMMIT');
        }),
      } as unknown as PrismaClient;

      await expect(
        RestoreService.restoreFreshInstallation({
          archivePath,
          passphrase: PASSPHRASE,
          confirmFreshInstallRecovery: true,
          storageConfig: { storageRoot: tempDir },
          prismaClient: fakeDb,
        })
      ).rejects.toMatchObject({ code: 'FILE_PROMOTION_PENDING_RECOVERY', statusCode: 500 });

      const listed = await RestoreJournalService.listJournals({ storageRoot: tempDir });
      expect(listed.journals).toHaveLength(1);
      expect(listed.journals[0].state).toBe('PROMOTION_PENDING_RECOVERY');
      expect(fs.existsSync(listed.journals[0].stagedDirs.receipts)).toBe(true);
    });

    it('preserves journal & staged files and throws RESTORE_COMMIT_OUTCOME_UNCERTAIN when witness lookup fails', async () => {
      const archivePath = await writeTestArchive({ dir: tempDir });

      const fakeDb = {
        company: { count: vi.fn().mockResolvedValue(0) },
        user: { count: vi.fn().mockResolvedValue(0) },
        auditLog: {
          findFirst: vi.fn().mockRejectedValue(new Error('ECONNREFUSED: PostgreSQL unavailable')),
        },
        $transaction: vi.fn(async () => {
          throw new Error('Connection terminated unexpectedly');
        }),
      } as unknown as PrismaClient;

      await expect(
        RestoreService.restoreFreshInstallation({
          archivePath,
          passphrase: PASSPHRASE,
          confirmFreshInstallRecovery: true,
          storageConfig: { storageRoot: tempDir },
          prismaClient: fakeDb,
        })
      ).rejects.toMatchObject({ code: 'RESTORE_COMMIT_OUTCOME_UNCERTAIN', statusCode: 500 });

      const listed = await RestoreJournalService.listJournals({ storageRoot: tempDir });
      expect(listed.journals).toHaveLength(1);
      expect(listed.journals[0].state).toBe('PROMOTION_PENDING_RECOVERY');
      expect(fs.existsSync(listed.journals[0].stagedDirs.receipts)).toBe(true);
    });
  });

  describe('MEDIUM-3: Bounded PostgreSQL NUMERIC(18,4) invoice rounding tolerance', () => {
    it('accepts valid multi-line fractional-tax invoices with <= 0.0002 header drift and <= (N+1)*0.00005 line drift', async () => {
      // 3 lines of qty=1, price=33.33, taxRate=18.125% -> sum(lineTotal)=118.1133 vs total=118.1132 (drift 0.0001)
      const tx = buildMockAccountingTx({
        invoice: [
          {
            id: 'inv-frac',
            invoiceNumber: 'INV-FRAC-1',
            status: 'DRAFT',
            customerId: 'c1',
            subtotal: new Prisma.Decimal('99.9900'),
            discountTotal: new Prisma.Decimal('0.0000'),
            taxTotal: new Prisma.Decimal('18.1232'),
            total: new Prisma.Decimal('118.1132'),
            amountPaid: new Prisma.Decimal('0.0000'),
            balanceDue: new Prisma.Decimal('118.1132'),
            journalEntryId: null,
          },
        ],
        invoiceLine: [
          { id: 'l1', invoiceId: 'inv-frac', lineTotal: new Prisma.Decimal('39.3711') },
          { id: 'l2', invoiceId: 'inv-frac', lineTotal: new Prisma.Decimal('39.3711') },
          { id: 'l3', invoiceId: 'inv-frac', lineTotal: new Prisma.Decimal('39.3711') },
        ],
      });

      const report = await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, COMPANY_ID);
      expect(report.verified).toBe(true);
    });

    it('rejects single-line drift of 0.0001 and multi-line material drift of 0.01', async () => {
      const singleLineDriftTx = buildMockAccountingTx({
        invoice: [
          {
            id: 'inv-1l',
            invoiceNumber: 'INV-1L-BAD',
            status: 'DRAFT',
            customerId: 'c1',
            subtotal: new Prisma.Decimal('100.0000'),
            discountTotal: new Prisma.Decimal('0.0000'),
            taxTotal: new Prisma.Decimal('0.0000'),
            total: new Prisma.Decimal('100.0000'),
            amountPaid: new Prisma.Decimal('0.0000'),
            balanceDue: new Prisma.Decimal('100.0000'),
            journalEntryId: null,
          },
        ],
        invoiceLine: [
          { id: 'l1', invoiceId: 'inv-1l', lineTotal: new Prisma.Decimal('100.0001') },
        ],
      });
      await expect(
        RestoreAccountingVerifier.verifyCompanyInTransaction(singleLineDriftTx, COMPANY_ID)
      ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });

      const materialDriftTx = buildMockAccountingTx({
        invoice: [
          {
            id: 'inv-mat',
            invoiceNumber: 'INV-MAT-BAD',
            status: 'DRAFT',
            customerId: 'c1',
            subtotal: new Prisma.Decimal('99.9900'),
            discountTotal: new Prisma.Decimal('0.0000'),
            taxTotal: new Prisma.Decimal('18.1200'),
            total: new Prisma.Decimal('118.1200'), // off by 0.01!
            amountPaid: new Prisma.Decimal('0.0000'),
            balanceDue: new Prisma.Decimal('118.1200'),
            journalEntryId: null,
          },
        ],
      });
      await expect(
        RestoreAccountingVerifier.verifyCompanyInTransaction(materialDriftTx, COMPANY_ID)
      ).rejects.toMatchObject({ code: 'ACCOUNTING_INTEGRITY_VIOLATION' });
    });
  });

  describe('MEDIUM-4: Exact canonical journal path binding', () => {
    it('rejects cross-run, cross-company, traversal, relative, and non-normalized paths in both RestoreJournalService and StagedCompanyFileRestore', async () => {
      const storageConfig = { storageRoot: tempDir };
      const expected = buildExpectedRestoreAreaPaths(COMPANY_ID, RESTORE_ID, storageConfig);
      const otherRun = buildExpectedRestoreAreaPaths(COMPANY_ID, OTHER_RESTORE_ID, storageConfig);
      const otherCompany = buildExpectedRestoreAreaPaths(COMPANY_B_ID, RESTORE_ID, storageConfig);

      const baseRecord: RestoreJournalRecord = {
        version: 1,
        restoreId: RESTORE_ID,
        companyId: COMPANY_ID,
        mode: 'EXISTING_COMPANY',
        sourceBackupId: ACTIVE_ASSET_ID,
        sourceArchiveSha256: 'a'.repeat(64),
        safetyBackupId: null,
        state: 'PREPARED',
        stagedDirs: { ...expected.stagedDirs },
        rollbackDirs: { ...expected.rollbackDirs },
        liveDirs: { ...expected.liveDirs },
        areaStatus: { receipts: 'PENDING', branding: 'PENDING' },
        expectedFiles: { receipts: [], branding: [] },
        lastError: null,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      };

      expect(validateJournalRecord(baseRecord, storageConfig).restoreId).toBe(RESTORE_ID);

      const tamperedVariants: Array<{ record: RestoreJournalRecord; area: 'receipts' | 'branding' }> = [
        // Another restore run's staged dir
        {
          area: 'receipts',
          record: { ...baseRecord, stagedDirs: { ...baseRecord.stagedDirs, receipts: otherRun.stagedDirs.receipts } },
        },
        // Another company's rollback dir
        {
          area: 'branding',
          record: { ...baseRecord, rollbackDirs: { ...baseRecord.rollbackDirs, branding: otherCompany.rollbackDirs.branding } },
        },
        // Traversal segment
        {
          area: 'receipts',
          record: {
            ...baseRecord,
            stagedDirs: {
              ...baseRecord.stagedDirs,
              receipts: `${expected.areaTmpRoots.receipts}/${otherRun.runSlug}/../${expected.runSlug}/staged`,
            },
          },
        },
        // Relative path
        {
          area: 'receipts',
          record: { ...baseRecord, stagedDirs: { ...baseRecord.stagedDirs, receipts: '.restore-tmp/staged' } },
        },
        // Non-normalized trailing slash
        {
          area: 'receipts',
          record: { ...baseRecord, liveDirs: { ...baseRecord.liveDirs, receipts: `${expected.liveDirs.receipts}/` } },
        },
      ];

      for (const { record: tampered, area } of tamperedVariants) {
        expect(() => validateJournalRecord(tampered, storageConfig)).toThrow(RestoreJournalError);
        await expect(
          StagedCompanyFileRestore.reconcileCommittedAreaFromJournal(
            tampered,
            area,
            storageConfig
          )
        ).rejects.toBeInstanceOf(RestoreFileError);
        await expect(
          StagedCompanyFileRestore.reconcileAbortedAreaFromJournal(
            tampered,
            area,
            storageConfig
          )
        ).rejects.toBeInstanceOf(RestoreFileError);
        await expect(
          StagedCompanyFileRestore.removeCompletedJournalRunDirs(tampered, storageConfig)
        ).rejects.toBeInstanceOf(RestoreFileError);
      }
    });
  });

  describe('LOW-2: Defense-in-depth secret redaction', () => {
    it('redacts Bearer JWTs, raw JWTs, Postgres URIs, encrypted envelopes, and raw 64-hex keys while preserving explicit SHA-256 metadata fields', async () => {
      const fakeJwt =
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6IlNVUEVSX0FETUlOIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      const fakeKeyHex = 'f'.repeat(64);
      const fakeSha256 = 'a'.repeat(64);
      const rawLeak = new Error(
        `Failed calling postgres://admin:SuperSecretPass@db:5432/core_erp with Bearer ${fakeJwt}, raw=${fakeJwt}, env=enc:v1:abc:def:ghi, key=${fakeKeyHex}`
      );

      const redacted = sanitizeErrorMessage(rawLeak);
      expect(redacted).not.toContain('SuperSecretPass');
      expect(redacted).not.toContain(fakeJwt);
      expect(redacted).not.toContain('enc:v1:abc:def:ghi');
      expect(redacted).not.toContain(fakeKeyHex);
      expect(redacted).toContain('Bearer [REDACTED]');
      expect(redacted).toContain('[REDACTED_JWT]');
      expect(redacted).toContain('[REDACTED_CIPHERTEXT]');
      expect(redacted).toContain('[REDACTED_KEY]');

      // Journal rejects forbidden JWT / Bearer tokens in raw serialized payloads and sanitizes lastError
      const sanitizedText = sanitizeSensitiveText(`key=${fakeKeyHex}`);
      expect(sanitizedText).toBe('key=[REDACTED_KEY]');

      const auditDb = {
        auditLog: {
          create: vi.fn(async (args: { data: Record<string, unknown> }) => args.data),
        },
      };
      const entry = await AuditService.log(
        {
          companyId: COMPANY_ID,
          action: 'COMPANY_RESTORE_FAILED',
          entity: 'CompanyRestore',
          entityId: RESTORE_ID,
          severity: 'CRITICAL',
          metadata: {
            sourceArchiveSha256: fakeSha256,
            errorSummary: rawLeak.message,
          },
        },
        auditDb
      );
      const details = JSON.parse(String(entry.details)) as Record<string, string>;
      expect(details.sourceArchiveSha256).toBe(fakeSha256);
      expect(details.errorSummary).not.toContain('SuperSecretPass');
      expect(details.errorSummary).not.toContain(fakeJwt);
      expect(details.errorSummary).not.toContain(fakeKeyHex);
    });
  });
});
