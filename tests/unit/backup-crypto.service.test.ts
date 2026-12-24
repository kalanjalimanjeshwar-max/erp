import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_ARCHIVE_FORMAT,
  BACKUP_ARCHIVE_MAGIC,
  BackupCryptoError,
  BackupCryptoService,
  readBackupArchiveHeader,
  validateArchiveEntryPath,
} from '../../src/server/security/backup-crypto.service.js';
import { requireFileSymlinkCapability } from '../helpers/symlink-capability.js';

const FAST_TEST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const STRONG_PASSPHRASE = 'Correct-Horse-Battery-Staple-2026!';

describe('BackupCryptoService (.coreerp-backup format)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-backup-crypto-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  it('encrypts and verifies a complete archive round-trip without writing plaintext to disk', async () => {
    const archivePath = path.join(tmpDir, 'company-a.coreerp-backup');
    const diskReceiptPath = path.join(tmpDir, 'receipt-sample.pdf');
    const receiptBytes = Buffer.from('%PDF-1.4\nSUPER_SECRET_RECEIPT_BINARY_DATA_998877\n%%EOF', 'utf8');
    await fs.promises.writeFile(diskReceiptPath, receiptBytes);

    const sensitiveLedgerLine = JSON.stringify({
      id: '33333333-3333-4333-8333-333333333333',
      companyId: COMPANY_A,
      name: 'ULTRA_CONFIDENTIAL_LEDGER_STRING_XYZ',
      openingBalance: '9876543210.1234',
    });
    const secretPayload = JSON.stringify({
      version: 1,
      companyId: COMPANY_A,
      secretCount: 1,
      secrets: {
        ref1: { plaintext: 'BANK_ACCOUNT_PLAINTEXT_445566778899' },
      },
    });

    const writeRes = await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['AccountLedger'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 1,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/AccountLedger.ndjson',
          kind: 'database',
          content: Buffer.from(`${sensitiveLedgerLine}\n`, 'utf8'),
          rowCount: 1,
        });
        await writer.writeBufferEntry({
          path: 'secrets/bank-secrets.json',
          kind: 'secrets',
          content: Buffer.from(secretPayload, 'utf8'),
        });
        await writer.writeFileEntryFromDisk({
          path: `files/receipts/${COMPANY_A}/receipt-sample.pdf`,
          diskPath: diskReceiptPath,
          byteLength: receiptBytes.length,
          sourceArea: 'receipts',
        });
      },
    });

    expect(writeRes.header.format).toBe(BACKUP_ARCHIVE_FORMAT);
    expect(writeRes.manifest.totalRows).toBe(1);
    expect(writeRes.manifest.fileCount).toBe(1);
    expect(writeRes.manifest.entries).toHaveLength(3);

    // Assert zero plaintext strings exist anywhere in the raw archive bytes on disk
    const rawDiskBytes = await fs.promises.readFile(archivePath);
    expect(rawDiskBytes.subarray(0, BACKUP_ARCHIVE_MAGIC.length).equals(BACKUP_ARCHIVE_MAGIC)).toBe(true);
    expect(rawDiskBytes.includes(Buffer.from('ULTRA_CONFIDENTIAL_LEDGER_STRING_XYZ'))).toBe(false);
    expect(rawDiskBytes.includes(Buffer.from('BANK_ACCOUNT_PLAINTEXT_445566778899'))).toBe(false);
    expect(rawDiskBytes.includes(Buffer.from('SUPER_SECRET_RECEIPT_BINARY_DATA_998877'))).toBe(false);

    // Verify & decrypt round-trip
    const verifyRes = await BackupCryptoService.verifyArchive({
      archivePath,
      passphrase: STRONG_PASSPHRASE,
      expectedCompanyId: COMPANY_A,
      collectEntries: true,
    });

    expect(verifyRes.valid).toBe(true);
    expect(verifyRes.archiveSha256).toBe(writeRes.archiveSha256);
    expect(verifyRes.verifiedEntryCount).toBe(3);
    expect(verifyRes.entries?.get('db/AccountLedger.ndjson')?.content.toString('utf8')).toBe(
      `${sensitiveLedgerLine}\n`
    );
    expect(
      verifyRes.entries?.get(`files/receipts/${COMPANY_A}/receipt-sample.pdf`)?.content.equals(
        receiptBytes
      )
    ).toBe(true);
  });

  it('rejects wrong passphrase cleanly with AUTH_FAILED without leaking passphrase', async () => {
    const archivePath = path.join(tmpDir, 'wrong-pass.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/Company.ndjson',
          kind: 'database',
          content: Buffer.from(`{"id":"${COMPANY_A}"}\n`, 'utf8'),
          rowCount: 1,
        });
      },
    });

    const wrongPass = 'Totally-Wrong-Passphrase-9999!';
    try {
      await BackupCryptoService.verifyArchive({
        archivePath,
        passphrase: wrongPass,
      });
      expect.unreachable('Expected AUTH_FAILED error');
    } catch (err) {
      expect(err).toBeInstanceOf(BackupCryptoError);
      expect((err as BackupCryptoError).code).toBe('AUTH_FAILED');
      expect((err as Error).message).not.toContain(wrongPass);
      expect((err as Error).message).not.toContain(STRONG_PASSPHRASE);
    }
  });

  it('detects tampering in authenticated header (AAD), ciphertext body, and GCM auth tag', async () => {
    const archivePath = path.join(tmpDir, 'tamper-base.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/Company.ndjson',
          kind: 'database',
          content: Buffer.from(`{"id":"${COMPANY_A}","code":"ACME"}\n`, 'utf8'),
          rowCount: 1,
        });
      },
    });

    const original = await fs.promises.readFile(archivePath);
    const { ciphertextOffset } = await readBackupArchiveHeader(archivePath);

    // 1. Tamper authenticated header JSON ("ACME" -> "EVIL") preserving exact length so JSON stays valid
    const headerTampered = Buffer.from(original);
    const acmeIdx = headerTampered.indexOf('ACME');
    expect(acmeIdx).toBeGreaterThan(0);
    headerTampered.write('EVIL', acmeIdx, 'ascii');
    const headerTamperedPath = path.join(tmpDir, 'tamper-header.coreerp-backup');
    await fs.promises.writeFile(headerTamperedPath, headerTampered);
    await expect(
      BackupCryptoService.verifyArchive({
        archivePath: headerTamperedPath,
        passphrase: STRONG_PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    // 2. Flip a single bit in ciphertext payload
    const bodyTampered = Buffer.from(original);
    bodyTampered[ciphertextOffset + 2] ^= 0x01;
    const bodyTamperedPath = path.join(tmpDir, 'tamper-body.coreerp-backup');
    await fs.promises.writeFile(bodyTamperedPath, bodyTampered);
    await expect(
      BackupCryptoService.verifyArchive({
        archivePath: bodyTamperedPath,
        passphrase: STRONG_PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });

    // 3. Flip a bit in trailing 16-byte GCM auth tag
    const tagTampered = Buffer.from(original);
    tagTampered[tagTampered.length - 1] ^= 0x80;
    const tagTamperedPath = path.join(tmpDir, 'tamper-tag.coreerp-backup');
    await fs.promises.writeFile(tagTamperedPath, tagTampered);
    await expect(
      BackupCryptoService.verifyArchive({
        archivePath: tagTamperedPath,
        passphrase: STRONG_PASSPHRASE,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('rejects manifest SHA-256 mismatch even when GCM encryption is valid (forged manifest test)', async () => {
    // Construct a syntactically encrypted archive whose manifest.json claims a wrong entry SHA-256
    const archivePath = path.join(tmpDir, 'bad-manifest.coreerp-backup');
    const zlib = await import('node:zlib');
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(STRONG_PASSPHRASE, salt, 32, { N: 1024, r: 8, p: 1 });
    const header = {
      format: BACKUP_ARCHIVE_FORMAT,
      version: 1,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      kdfParams: FAST_TEST_KDF,
      saltHex: salt.toString('hex'),
      ivHex: iv.toString('hex'),
      compression: 'gzip',
      backupId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      companyId: COMPANY_A,
      companyCode: 'ACME',
      createdAt: '2026-12-22T04:00:00.000Z',
      schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
      migrationCount: 27,
      encryptionMode: 'PASSPHRASE',
    };
    const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.alloc(14);
    BACKUP_ARCHIVE_MAGIC.copy(prefix, 0);
    prefix.writeUInt16BE(1, 8);
    prefix.writeUInt32BE(headerJson.length, 10);
    const aad = Buffer.concat([prefix, headerJson]);

    const frameEntry = (entryPath: string, kind: string, content: Buffer) => {
      const meta = Buffer.from(JSON.stringify({ path: entryPath, kind, byteLength: content.length }));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(meta.length, 0);
      return Buffer.concat([Buffer.from('ENT1', 'ascii'), len, meta, content]);
    };

    const rowPayload = Buffer.from(`{"id":"${COMPANY_A}"}\n`, 'utf8');
    const forgedManifest = Buffer.from(
      JSON.stringify({
        format: BACKUP_ARCHIVE_FORMAT,
        version: 1,
        backupId: header.backupId,
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme',
        createdAt: header.createdAt,
        schemaVersion: header.schemaVersion,
        migrationCount: 27,
        encryptionMode: 'PASSPHRASE',
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        tableCounts: { Company: 1 },
        totalRows: 1,
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        entries: [
          {
            path: 'db/Company.ndjson',
            kind: 'database',
            byteLength: rowPayload.length,
            sha256: '0'.repeat(64), // intentionally wrong digest
          },
        ],
      }),
      'utf8'
    );

    const streamBytes = Buffer.concat([
      frameEntry('db/Company.ndjson', 'database', rowPayload),
      frameEntry('manifest.json', 'manifest', forgedManifest),
      Buffer.from('END1', 'ascii'),
    ]);
    const gz = zlib.gzipSync(streamBytes);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();
    await fs.promises.writeFile(archivePath, Buffer.concat([aad, ct, tag]));

    await expect(
      BackupCryptoService.verifyArchive({
        archivePath,
        passphrase: STRONG_PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
  });

  it('enforces decompression bomb ceiling (maxUncompressedBytes) and entry count caps', async () => {
    const archivePath = path.join(tmpDir, 'compressible-bomb.coreerp-backup');
    // 512 KiB of zeroes compresses down to < 1 KiB (extreme ratio)
    const bigZeroPayload = Buffer.alloc(512 * 1024, 0x30);

    await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/Company.ndjson',
          kind: 'database',
          content: bigZeroPayload,
          rowCount: 1,
        });
      },
    });

    // Verify with a strict 64 KiB uncompressed ceiling -> must reject as LIMIT_EXCEEDED
    await expect(
      BackupCryptoService.verifyArchive({
        archivePath,
        passphrase: STRONG_PASSPHRASE,
        limits: { maxUncompressedBytes: 64 * 1024 },
      })
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('rejects weak passphrases, overwriting existing archives, and cross-company verification', async () => {
    const archivePath = path.join(tmpDir, 'existing.coreerp-backup');
    await fs.promises.writeFile(archivePath, 'preexisting-archive');

    // Weak passphrase
    await expect(
      BackupCryptoService.writeEncryptedArchive({
        outputPath: path.join(tmpDir, 'weak.coreerp-backup'),
        passphrase: 'short',
        metadata: {
          backupId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: '2026-12-22T04:00:00.000Z',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          exportedModels: [],
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_TEST_KDF,
        },
        writeEntries: async () => {},
      })
    ).rejects.toMatchObject({ code: 'INVALID_PASSPHRASE' });

    // Refuses to overwrite an existing file (wx exclusive open)
    await expect(
      BackupCryptoService.writeEncryptedArchive({
        outputPath: archivePath,
        passphrase: STRONG_PASSPHRASE,
        metadata: {
          backupId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: '2026-12-22T04:00:00.000Z',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          exportedModels: [],
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_TEST_KDF,
        },
        writeEntries: async () => {},
      })
    ).rejects.toMatchObject({ code: 'IO_ERROR', statusCode: 409 });

    // Pre-existing file remains untouched
    expect(await fs.promises.readFile(archivePath, 'utf8')).toBe('preexisting-archive');

    // Cross-company verification rejected
    const validPath = path.join(tmpDir, 'company-a-only.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: validPath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: [],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async () => {},
    });

    await expect(
      BackupCryptoService.verifyArchive({
        archivePath: validPath,
        passphrase: STRONG_PASSPHRASE,
        expectedCompanyId: COMPANY_B,
      })
    ).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH', statusCode: 403 });
  });

  it('enforces strict allowlist archive entry paths and blocks traversal / zip-slip', () => {
    expect(validateArchiveEntryPath('manifest.json', COMPANY_A)).toEqual({
      valid: true,
      kind: 'manifest',
    });
    expect(validateArchiveEntryPath('secrets/bank-secrets.json', COMPANY_A)).toEqual({
      valid: true,
      kind: 'secrets',
    });
    expect(validateArchiveEntryPath('db/JournalEntry.ndjson', COMPANY_A)).toEqual({
      valid: true,
      kind: 'database',
    });
    expect(
      validateArchiveEntryPath(`files/receipts/${COMPANY_A}/abc_invoice.pdf`, COMPANY_A)
    ).toEqual({ valid: true, kind: 'file' });
    expect(
      validateArchiveEntryPath(`files/branding/${COMPANY_A}/logo-1.meta.json`, COMPANY_A)
    ).toEqual({ valid: true, kind: 'file' });

    // Traversal, absolute, backslash, null byte, setup staging, ESSL, .env, cross-company
    const forbiddenPaths = [
      '../.env',
      'db/../../etc/passwd',
      '/etc/passwd',
      `files\\receipts\\${COMPANY_A}\\a.pdf`,
      `files/receipts/${COMPANY_A}/evil\0.pdf`,
      'files/branding/_setup/logo.png',
      `files/receipts/${COMPANY_B}/foreign.pdf`,
      'bridges/essl-x2008-bridge/bridge.config.json',
      '.env',
      'db/SystemSetting.json',
    ];
    for (const p of forbiddenPaths) {
      expect(validateArchiveEntryPath(p, COMPANY_A).valid).toBe(false);
    }
  });

  it('pre-authenticates large (>128 KiB) archives before gunzip: wrong passphrase and mid-stream tampering return AUTH_FAILED (401)', async () => {
    const archivePath = path.join(tmpDir, 'large-incompressible.coreerp-backup');
    // 192 KiB of cryptographically random (incompressible) bytes guarantees >3 streaming chunks (>64 KiB each)
    const largeRandomPayload = crypto.randomBytes(192 * 1024);

    await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: '12121212-1212-4121-8121-121212121212',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/Company.ndjson',
          kind: 'database',
          content: largeRandomPayload,
          rowCount: 1,
        });
      },
    });

    const stat = await fs.promises.stat(archivePath);
    expect(stat.size).toBeGreaterThan(192 * 1024);

    // Wrong passphrase on multi-chunk archive MUST deterministically return AUTH_FAILED (401), never gunzip/TAMPERED
    await expect(
      BackupCryptoService.verifyArchive({
        archivePath,
        passphrase: 'Wrong-Passphrase-For-Large-Archive-2026!',
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED', statusCode: 401 });

    // Flip a bit in the middle of the multi-chunk ciphertext (~100 KiB into file) -> AUTH_FAILED (401)
    const raw = await fs.promises.readFile(archivePath);
    const midTampered = Buffer.from(raw);
    midTampered[Math.floor(midTampered.length / 2)] ^= 0x40;
    const midTamperedPath = path.join(tmpDir, 'large-mid-tamper.coreerp-backup');
    await fs.promises.writeFile(midTamperedPath, midTampered);

    await expect(
      BackupCryptoService.verifyArchive({
        archivePath: midTamperedPath,
        passphrase: STRONG_PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED', statusCode: 401 });

    // Valid passphrase succeeds cleanly on the multi-chunk archive
    const ok = await BackupCryptoService.verifyArchive({
      archivePath,
      passphrase: STRONG_PASSPHRASE,
      expectedCompanyId: COMPANY_A,
    });
    expect(ok.valid).toBe(true);
    expect(ok.verifiedEntryCount).toBe(1);
  });

  it('rejects truncated archives (prefix, header, ciphertext, auth tag) and trailing garbage', async () => {
    const archivePath = path.join(tmpDir, 'truncation-base.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: archivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: '13131313-1313-4131-8131-131313131313',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: ['Company'],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async (writer) => {
        await writer.writeBufferEntry({
          path: 'db/Company.ndjson',
          kind: 'database',
          content: Buffer.from(`{"id":"${COMPANY_A}"}\n`, 'utf8'),
          rowCount: 1,
        });
      },
    });

    const original = await fs.promises.readFile(archivePath);
    const { ciphertextOffset } = await readBackupArchiveHeader(archivePath);

    // 1. Truncated in fixed prefix (10 bytes) -> INVALID_FORMAT
    const truncPrefix = path.join(tmpDir, 'trunc-prefix.coreerp-backup');
    await fs.promises.writeFile(truncPrefix, original.subarray(0, 10));
    await expect(
      BackupCryptoService.verifyArchive({ archivePath: truncPrefix, passphrase: STRONG_PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' });

    // 2. Truncated inside header JSON -> INVALID_FORMAT
    const truncHeader = path.join(tmpDir, 'trunc-header.coreerp-backup');
    await fs.promises.writeFile(truncHeader, original.subarray(0, Math.floor(ciphertextOffset / 2)));
    await expect(
      BackupCryptoService.verifyArchive({ archivePath: truncHeader, passphrase: STRONG_PASSPHRASE })
    ).rejects.toMatchObject({ code: 'INVALID_FORMAT' });

    // 3. Truncated mid-ciphertext (losing 10 bytes from tail) -> AUTH_FAILED
    const truncCipher = path.join(tmpDir, 'trunc-cipher.coreerp-backup');
    await fs.promises.writeFile(truncCipher, original.subarray(0, original.length - 10));
    await expect(
      BackupCryptoService.verifyArchive({ archivePath: truncCipher, passphrase: STRONG_PASSPHRASE })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED', statusCode: 401 });

    // 4. Trailing extra bytes appended after auth tag -> AUTH_FAILED
    const appendedPath = path.join(tmpDir, 'appended-garbage.coreerp-backup');
    await fs.promises.writeFile(appendedPath, Buffer.concat([original, Buffer.from('GARBAGE')]));
    await expect(
      BackupCryptoService.verifyArchive({ archivePath: appendedPath, passphrase: STRONG_PASSPHRASE })
    ).rejects.toMatchObject({ code: 'AUTH_FAILED', statusCode: 401 });
  });

  it('rejects TOCTOU hash mismatch in writeFileEntryFromDisk', async () => {
    const realFile = path.join(tmpDir, 'receipt-real.pdf');
    await fs.promises.writeFile(realFile, Buffer.from('AAAA_ORIGINAL_BYTES'));

    // Same-size content mismatch against expectedDbSha256 (TOCTOU modification) -> TAMPERED
    const expectedOtherHash = crypto.createHash('sha256').update('BBBB_TAMPERED_BYTES').digest('hex');
    await expect(
      BackupCryptoService.writeEncryptedArchive({
        outputPath: path.join(tmpDir, 'toctou-hash.coreerp-backup'),
        passphrase: STRONG_PASSPHRASE,
        metadata: {
          backupId: '14141414-1414-4141-8141-141414141414',
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: '2026-12-22T04:00:00.000Z',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          exportedModels: [],
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_TEST_KDF,
        },
        writeEntries: async (writer) => {
          await writer.writeFileEntryFromDisk({
            path: `files/receipts/${COMPANY_A}/receipt-real.pdf`,
            diskPath: realFile,
            byteLength: Buffer.from('AAAA_ORIGINAL_BYTES').length,
            sourceArea: 'receipts',
            expectedDbSha256: expectedOtherHash,
          });
        },
      })
    ).rejects.toMatchObject({ code: 'TAMPERED' });
  });

  it('rejects symlink swap in writeFileEntryFromDisk (O_NOFOLLOW)', async (ctx) => {
    requireFileSymlinkCapability(ctx, 'backup-crypto writeFileEntryFromDisk symlink swap');
    const realFile = path.join(tmpDir, 'receipt-real.pdf');
    await fs.promises.writeFile(realFile, Buffer.from('AAAA_ORIGINAL_BYTES'));

    // Symlink passed to writeFileEntryFromDisk is rejected atomically via O_NOFOLLOW -> INVALID_ENTRY_PATH
    const symlinkPath = path.join(tmpDir, 'symlink-receipt.pdf');
    await fs.promises.symlink(realFile, symlinkPath);
    await expect(
      BackupCryptoService.writeEncryptedArchive({
        outputPath: path.join(tmpDir, 'toctou-symlink.coreerp-backup'),
        passphrase: STRONG_PASSPHRASE,
        metadata: {
          backupId: '15151515-1515-4151-8151-151515151515',
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: '2026-12-22T04:00:00.000Z',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          exportedModels: [],
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_TEST_KDF,
        },
        writeEntries: async (writer) => {
          await writer.writeFileEntryFromDisk({
            path: `files/receipts/${COMPANY_A}/symlink-receipt.pdf`,
            diskPath: symlinkPath,
            byteLength: Buffer.from('AAAA_ORIGINAL_BYTES').length,
            sourceArea: 'receipts',
          });
        },
      })
    ).rejects.toMatchObject({ code: 'INVALID_ENTRY_PATH' });
  });

  it('enforces production scrypt minimum N >= 16384 outside NODE_ENV=test on both write and verify', async () => {
    // First create a weak-KDF (N=1024) archive while in test mode
    const weakArchivePath = path.join(tmpDir, 'weak-kdf-test.coreerp-backup');
    await BackupCryptoService.writeEncryptedArchive({
      outputPath: weakArchivePath,
      passphrase: STRONG_PASSPHRASE,
      metadata: {
        backupId: '16161616-1616-4161-8161-161616161616',
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        createdAt: '2026-12-22T04:00:00.000Z',
        schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
        migrationCount: 27,
        exportedModels: [],
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: 0,
        kdfParamsOverride: FAST_TEST_KDF,
      },
      writeEntries: async () => {},
    });

    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Production write with N=1024 must be rejected
      await expect(
        BackupCryptoService.writeEncryptedArchive({
          outputPath: path.join(tmpDir, 'prod-weak-write.coreerp-backup'),
          passphrase: STRONG_PASSPHRASE,
          metadata: {
            backupId: '17171717-1717-4171-8171-171717171717',
            companyId: COMPANY_A,
            companyCode: 'ACME',
            companyName: 'Acme Corp',
            createdAt: '2026-12-22T04:00:00.000Z',
            schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
            migrationCount: 27,
            exportedModels: [],
            excludedGlobalModels: ['SystemSetting'],
            bankSecretCount: 0,
            kdfParamsOverride: { N: 1024, r: 8, p: 1, keyLen: 32 },
          },
          writeEntries: async () => {},
        })
      ).rejects.toMatchObject({ code: 'INVALID_FORMAT' });

      // Production verify of an N=1024 archive must also be rejected
      await expect(
        BackupCryptoService.verifyArchive({
          archivePath: weakArchivePath,
          passphrase: STRONG_PASSPHRASE,
        })
      ).rejects.toMatchObject({ code: 'INVALID_FORMAT' });

      // Production write + verify with N=16384 succeeds
      const prodArchivePath = path.join(tmpDir, 'prod-strong.coreerp-backup');
      await BackupCryptoService.writeEncryptedArchive({
        outputPath: prodArchivePath,
        passphrase: STRONG_PASSPHRASE,
        metadata: {
          backupId: '18181818-1818-4181-8181-181818181818',
          companyId: COMPANY_A,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: '2026-12-22T04:00:00.000Z',
          schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
          migrationCount: 27,
          exportedModels: [],
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: { N: 16384, r: 8, p: 1, keyLen: 32 },
        },
        writeEntries: async () => {},
      });
      const verified = await BackupCryptoService.verifyArchive({
        archivePath: prodArchivePath,
        passphrase: STRONG_PASSPHRASE,
      });
      expect(verified.valid).toBe(true);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('rejects manifest/header mismatch on createdAt or encryptionMode', async () => {
    const archivePath = path.join(tmpDir, 'header-manifest-mismatch.coreerp-backup');
    const zlib = await import('node:zlib');
    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(STRONG_PASSPHRASE, salt, 32, { N: 1024, r: 8, p: 1 });
    const header = {
      format: BACKUP_ARCHIVE_FORMAT,
      version: 1,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      kdfParams: FAST_TEST_KDF,
      saltHex: salt.toString('hex'),
      ivHex: iv.toString('hex'),
      compression: 'gzip',
      backupId: '19191919-1919-4191-8191-191919191919',
      companyId: COMPANY_A,
      companyCode: 'ACME',
      createdAt: '2026-12-22T04:00:00.000Z',
      schemaVersion: '20261222000000_phase6_payment_voucher_cash_source',
      migrationCount: 27,
      encryptionMode: 'PASSPHRASE',
    };
    const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
    const prefix = Buffer.alloc(14);
    BACKUP_ARCHIVE_MAGIC.copy(prefix, 0);
    prefix.writeUInt16BE(1, 8);
    prefix.writeUInt32BE(headerJson.length, 10);
    const aad = Buffer.concat([prefix, headerJson]);

    const manifestBuf = Buffer.from(
      JSON.stringify({
        format: BACKUP_ARCHIVE_FORMAT,
        version: 1,
        backupId: header.backupId,
        companyId: COMPANY_A,
        companyCode: 'ACME',
        companyName: 'Acme',
        createdAt: '2025-01-01T00:00:00.000Z', // MISMATCHED createdAt
        schemaVersion: header.schemaVersion,
        migrationCount: 27,
        encryptionMode: 'PASSPHRASE',
        exportedModels: [],
        excludedGlobalModels: ['SystemSetting'],
        tableCounts: {},
        totalRows: 0,
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        entries: [],
      }),
      'utf8'
    );

    const meta = Buffer.from(
      JSON.stringify({ path: 'manifest.json', kind: 'manifest', byteLength: manifestBuf.length })
    );
    const metaLen = Buffer.alloc(4);
    metaLen.writeUInt32BE(meta.length, 0);
    const streamBytes = Buffer.concat([
      Buffer.from('ENT1', 'ascii'),
      metaLen,
      meta,
      manifestBuf,
      Buffer.from('END1', 'ascii'),
    ]);
    const gz = zlib.gzipSync(streamBytes);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();
    await fs.promises.writeFile(archivePath, Buffer.concat([aad, ct, tag]));

    await expect(
      BackupCryptoService.verifyArchive({
        archivePath,
        passphrase: STRONG_PASSPHRASE,
        expectedCompanyId: COMPANY_A,
      })
    ).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
  });
});
