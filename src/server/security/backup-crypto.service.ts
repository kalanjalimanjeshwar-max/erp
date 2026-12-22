import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform, PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

/**
 * CoreERP Portable Encrypted Backup Archive Engine (Phase 11B)
 *
 * Binary Envelope Format (`.coreerp-backup`, Version 1):
 *   [8 bytes]   Magic: "CERPBAK\0"
 *   [2 bytes]   Format version (uint16BE = 1)
 *   [4 bytes]   Authenticated header JSON byte length (uint32BE, <= 64 KiB)
 *   [N bytes]   UTF-8 Authenticated Header JSON (bound as AES-256-GCM AAD together with prefix)
 *   [M bytes]   AES-256-GCM ciphertext of gzip-compressed framed entry stream
 *   [16 bytes]  AES-256-GCM authentication tag
 *
 * Framed Entry Stream (inside gzip + AES-256-GCM):
 *   Repeated entries:
 *     [4 bytes] "ENT1"
 *     [4 bytes] entry meta JSON byte length (uint32BE, <= 16 KiB)
 *     [K bytes] entry meta JSON: { path, kind, byteLength }
 *     [L bytes] raw entry payload bytes (exact `byteLength`)
 *   Final sentinel:
 *     [4 bytes] "END1"
 *
 * Security Guarantees:
 * - Zero plaintext is ever written to disk.
 * - Authenticated header (Magic + Version + Length + JSON) is bound as GCM AAD.
 * - scrypt key derivation with random 32-byte salt and random 12-byte GCM IV per archive.
 * - Hard resource caps protect against decompression bombs, oversized archives, and entry floods.
 * - Strict allowlist entry path validation blocks zip-slip and path traversal.
 */

export const BACKUP_ARCHIVE_MAGIC = Buffer.from('CERPBAK\0', 'ascii');
export const BACKUP_ARCHIVE_FORMAT = 'COREERP_BACKUP_V1' as const;
export const BACKUP_ARCHIVE_VERSION = 1;
export const BACKUP_ARCHIVE_EXTENSION = '.coreerp-backup';

const ENTRY_FRAME_MAGIC = Buffer.from('ENT1', 'ascii');
const STREAM_END_MAGIC = Buffer.from('END1', 'ascii');

const GCM_IV_LENGTH = 12;
const GCM_AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 32;
const DERIVED_KEY_LENGTH = 32;

const MAX_HEADER_BYTES = 64 * 1024; // 64 KiB
const MAX_ENTRY_META_BYTES = 16 * 1024; // 16 KiB
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024; // 16 MiB
const MIN_ARCHIVE_BYTES =
  BACKUP_ARCHIVE_MAGIC.length + 2 + 4 + 2 + GCM_AUTH_TAG_LENGTH;

export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;
export const MAX_BACKUP_PASSPHRASE_LENGTH = 512;

export const DEFAULT_SCRYPT_PARAMS = {
  N: 32768,
  r: 8,
  p: 1,
  keyLen: DERIVED_KEY_LENGTH,
  maxmem: 64 * 1024 * 1024,
} as const;

const MIN_PROD_SCRYPT_N = 16384;
const MIN_TEST_SCRYPT_N = 1024;
const MIN_PROD_SCRYPT_R = 8;
const MAX_ALLOWED_SCRYPT_N = 131072;
const MAX_ALLOWED_SCRYPT_R = 16;
const MAX_ALLOWED_SCRYPT_P = 4;

function isTestRuntimeEnvironment(): boolean {
  return process.env.NODE_ENV === 'test';
}

export interface BackupArchiveLimits {
  maxArchiveBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxEntryBytes: number;
}

export const DEFAULT_BACKUP_ARCHIVE_LIMITS: BackupArchiveLimits = {
  maxArchiveBytes: 512 * 1024 * 1024, // 512 MiB compressed encrypted archive
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024, // 2 GiB uncompressed ceiling
  maxEntries: 50_000,
  maxEntryBytes: 128 * 1024 * 1024, // 128 MiB per individual entry
};

export type BackupEncryptionMode = 'PASSPHRASE' | 'SERVER_KEY';
export type BackupEntryKind = 'database' | 'secrets' | 'file' | 'manifest';

export interface BackupScryptParams {
  N: number;
  r: number;
  p: number;
  keyLen: number;
}

export interface BackupArchiveHeader {
  format: typeof BACKUP_ARCHIVE_FORMAT;
  version: number;
  cipher: 'aes-256-gcm';
  kdf: 'scrypt';
  kdfParams: BackupScryptParams;
  saltHex: string;
  ivHex: string;
  compression: 'gzip';
  backupId: string;
  companyId: string;
  companyCode: string;
  createdAt: string;
  schemaVersion: string;
  migrationCount: number;
  encryptionMode: BackupEncryptionMode;
}

export interface BackupManifestEntry {
  path: string;
  kind: Exclude<BackupEntryKind, 'manifest'>;
  byteLength: number;
  sha256: string;
  rowCount?: number;
  sourceArea?: 'receipts' | 'branding';
  expectedDbSha256?: string | null;
}

export interface BackupArchiveManifest {
  format: typeof BACKUP_ARCHIVE_FORMAT;
  version: number;
  backupId: string;
  companyId: string;
  companyCode: string;
  companyName: string;
  createdAt: string;
  schemaVersion: string;
  migrationCount: number;
  encryptionMode: BackupEncryptionMode;
  exportedModels: string[];
  excludedGlobalModels: string[];
  tableCounts: Record<string, number>;
  totalRows: number;
  fileCount: number;
  totalFileBytes: number;
  bankSecretCount: number;
  entries: BackupManifestEntry[];
}

export type BackupCryptoErrorCode =
  | 'INVALID_PASSPHRASE'
  | 'INVALID_FORMAT'
  | 'UNSUPPORTED_VERSION'
  | 'AUTH_FAILED'
  | 'TAMPERED'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_ENTRY_PATH'
  | 'MANIFEST_MISMATCH'
  | 'IO_ERROR';

export class BackupCryptoError extends Error {
  public readonly code: BackupCryptoErrorCode;
  public readonly statusCode: number;

  constructor(code: BackupCryptoErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'BackupCryptoError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ArchiveWriteMetadata {
  backupId: string;
  companyId: string;
  companyCode: string;
  companyName: string;
  createdAt: string;
  schemaVersion: string;
  migrationCount: number;
  encryptionMode?: BackupEncryptionMode;
  exportedModels: string[];
  excludedGlobalModels: string[];
  bankSecretCount: number;
  kdfParamsOverride?: Partial<BackupScryptParams>;
}

export interface ArchiveWriteResult {
  header: BackupArchiveHeader;
  manifest: BackupArchiveManifest;
  archiveSizeBytes: number;
  archiveSha256: string;
}

export interface ArchiveVerificationResult {
  valid: boolean;
  header: BackupArchiveHeader;
  manifest: BackupArchiveManifest;
  archiveSizeBytes: number;
  archiveSha256: string;
  verifiedEntryCount: number;
  uncompressedBytes: number;
}

export interface DecryptedEntryRecord {
  path: string;
  kind: BackupEntryKind;
  byteLength: number;
  sha256: string;
  content: Buffer;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MODEL_NAME_REGEX = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_STORAGE_SEGMENT_REGEX = /^[A-Za-z0-9._-]{1,255}$/;

/**
 * Validates that an entry path inside the backup archive is strictly contained
 * within one of CoreERP's allowlisted virtual archive namespaces.
 */
export function validateArchiveEntryPath(
  entryPath: string,
  expectedCompanyId?: string
): { valid: boolean; kind?: BackupEntryKind; error?: string } {
  if (typeof entryPath !== 'string' || entryPath.length === 0 || entryPath.length > 512) {
    return { valid: false, error: 'Archive entry path is empty or exceeds maximum length.' };
  }
  if (
    entryPath.includes('\0') ||
    entryPath.includes('\\') ||
    entryPath.startsWith('/') ||
    entryPath.includes('..') ||
    entryPath.includes('//')
  ) {
    return { valid: false, error: `Unsafe archive entry path rejected: "${entryPath}".` };
  }

  if (entryPath === 'manifest.json') {
    return { valid: true, kind: 'manifest' };
  }

  if (entryPath === 'secrets/bank-secrets.json') {
    return { valid: true, kind: 'secrets' };
  }

  const segments = entryPath.split('/');
  if (segments.length === 2 && segments[0] === 'db') {
    const file = segments[1];
    if (!file.endsWith('.ndjson')) {
      return { valid: false, error: `Invalid database entry filename: "${entryPath}".` };
    }
    const modelName = file.slice(0, -'.ndjson'.length);
    if (!SAFE_MODEL_NAME_REGEX.test(modelName)) {
      return { valid: false, error: `Invalid model entry name: "${entryPath}".` };
    }
    return { valid: true, kind: 'database' };
  }

  if (
    segments.length === 4 &&
    segments[0] === 'files' &&
    (segments[1] === 'receipts' || segments[1] === 'branding')
  ) {
    const dirCompanyId = segments[2];
    const fileName = segments[3];
    if (!UUID_REGEX.test(dirCompanyId)) {
      return { valid: false, error: `Invalid companyId segment in file entry: "${entryPath}".` };
    }
    if (expectedCompanyId && dirCompanyId !== expectedCompanyId) {
      return {
        valid: false,
        error: `Cross-company file entry rejected: "${entryPath}" does not belong to target company.`,
      };
    }
    if (
      !SAFE_STORAGE_SEGMENT_REGEX.test(fileName) ||
      fileName === '.' ||
      fileName === '..' ||
      fileName.startsWith('_')
    ) {
      return { valid: false, error: `Unsafe storage filename in archive: "${entryPath}".` };
    }
    return { valid: true, kind: 'file' };
  }

  return { valid: false, error: `Disallowed archive entry namespace: "${entryPath}".` };
}

export function validateBackupPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string') {
    throw new BackupCryptoError('INVALID_PASSPHRASE', 'Backup passphrase must be a string.');
  }
  const trimmed = passphrase.trim();
  if (trimmed.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupCryptoError(
      'INVALID_PASSPHRASE',
      `Backup passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} non-whitespace characters.`
    );
  }
  if (passphrase.length > MAX_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupCryptoError(
      'INVALID_PASSPHRASE',
      `Backup passphrase exceeds maximum allowed length (${MAX_BACKUP_PASSPHRASE_LENGTH}).`
    );
  }
}

function validateScryptParams(params: BackupScryptParams): void {
  const isPowerOfTwo = (n: number) => n > 0 && (n & (n - 1)) === 0;
  const minAllowedN = isTestRuntimeEnvironment() ? MIN_TEST_SCRYPT_N : MIN_PROD_SCRYPT_N;
  const minAllowedR = isTestRuntimeEnvironment() ? 1 : MIN_PROD_SCRYPT_R;
  if (
    !Number.isInteger(params.N) ||
    !isPowerOfTwo(params.N) ||
    params.N < minAllowedN ||
    params.N > MAX_ALLOWED_SCRYPT_N
  ) {
    throw new BackupCryptoError(
      'INVALID_FORMAT',
      `Archive scrypt cost parameter N (${String(params.N)}) is outside permitted bounds (minimum ${minAllowedN}).`
    );
  }
  if (!Number.isInteger(params.r) || params.r < minAllowedR || params.r > MAX_ALLOWED_SCRYPT_R) {
    throw new BackupCryptoError(
      'INVALID_FORMAT',
      `Archive scrypt block parameter r (${String(params.r)}) is outside permitted bounds (minimum ${minAllowedR}).`
    );
  }
  if (!Number.isInteger(params.p) || params.p < 1 || params.p > MAX_ALLOWED_SCRYPT_P) {
    throw new BackupCryptoError(
      'INVALID_FORMAT',
      'Archive header contains invalid or unsupported scrypt parallelization parameter p.'
    );
  }
  if (params.keyLen !== DERIVED_KEY_LENGTH) {
    throw new BackupCryptoError(
      'INVALID_FORMAT',
      'Archive header specifies unsupported derived key length.'
    );
  }
}

async function deriveArchiveKey(
  passphrase: string,
  salt: Buffer,
  params: BackupScryptParams
): Promise<Buffer> {
  validateScryptParams(params);
  const estimatedMem = 128 * params.N * params.r;
  const maxmem = Math.max(DEFAULT_SCRYPT_PARAMS.maxmem, estimatedMem * 2);

  return new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(
      Buffer.from(passphrase, 'utf8'),
      salt,
      params.keyLen,
      { N: params.N, r: params.r, p: params.p, maxmem },
      (err, derivedKey) => {
        if (err) {
          reject(
            new BackupCryptoError(
              'AUTH_FAILED',
              'Failed to derive encryption key from backup passphrase.',
              500
            )
          );
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

function writeChunkToStream(stream: PassThrough, chunk: Buffer): Promise<void> {
  if (stream.write(chunk)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

/**
 * Streaming Writer handle passed to callers inside `BackupCryptoService.writeEncryptedArchive`.
 * Every byte written goes immediately through gzip -> AES-256-GCM -> exclusive output file.
 */
export class EncryptedArchiveEntryWriter {
  private readonly plainStream: PassThrough;
  private readonly companyId: string;
  private readonly limits: BackupArchiveLimits;
  private readonly writtenEntries: BackupManifestEntry[] = [];
  private readonly seenPaths = new Set<string>();
  private readonly tableCounts: Record<string, number> = {};
  private totalUncompressedBytes = 0;
  private totalRows = 0;
  private fileCount = 0;
  private totalFileBytes = 0;
  private closed = false;

  constructor(
    plainStream: PassThrough,
    companyId: string,
    limits: BackupArchiveLimits
  ) {
    this.plainStream = plainStream;
    this.companyId = companyId;
    this.limits = limits;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new BackupCryptoError('IO_ERROR', 'Archive entry writer is already finalized.', 500);
    }
  }

  private checkLimits(entryPath: string, byteLength: number): void {
    if (this.writtenEntries.length + 1 > this.limits.maxEntries) {
      throw new BackupCryptoError(
        'LIMIT_EXCEEDED',
        `Archive entry count exceeds maximum allowed limit (${this.limits.maxEntries}).`,
        413
      );
    }
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > this.limits.maxEntryBytes) {
      throw new BackupCryptoError(
        'LIMIT_EXCEEDED',
        `Entry "${entryPath}" exceeds maximum allowed entry size (${this.limits.maxEntryBytes} bytes).`,
        413
      );
    }
    if (this.totalUncompressedBytes + byteLength > this.limits.maxUncompressedBytes) {
      throw new BackupCryptoError(
        'LIMIT_EXCEEDED',
        `Uncompressed backup payload exceeds maximum allowed limit (${this.limits.maxUncompressedBytes} bytes).`,
        413
      );
    }
  }

  private async writeFrameHeader(
    entryPath: string,
    kind: BackupEntryKind,
    byteLength: number
  ): Promise<void> {
    const metaBuf = Buffer.from(
      JSON.stringify({ path: entryPath, kind, byteLength }),
      'utf8'
    );
    if (metaBuf.length > MAX_ENTRY_META_BYTES) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        `Entry metadata for "${entryPath}" exceeds maximum allowed length.`
      );
    }
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(metaBuf.length, 0);
    await writeChunkToStream(this.plainStream, ENTRY_FRAME_MAGIC);
    await writeChunkToStream(this.plainStream, lenBuf);
    await writeChunkToStream(this.plainStream, metaBuf);
  }

  async writeBufferEntry(params: {
    path: string;
    kind: Exclude<BackupEntryKind, 'manifest'>;
    content: Buffer;
    rowCount?: number;
    sourceArea?: 'receipts' | 'branding';
    expectedDbSha256?: string | null;
  }): Promise<BackupManifestEntry> {
    this.assertOpen();
    const pathCheck = validateArchiveEntryPath(params.path, this.companyId);
    if (!pathCheck.valid || pathCheck.kind !== params.kind) {
      throw new BackupCryptoError(
        'INVALID_ENTRY_PATH',
        pathCheck.error || `Entry path "${params.path}" does not match kind "${params.kind}".`
      );
    }
    if (this.seenPaths.has(params.path)) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        `Duplicate archive entry path "${params.path}" is not allowed.`
      );
    }

    this.checkLimits(params.path, params.content.length);

    const sha256 = crypto.createHash('sha256').update(params.content).digest('hex');
    await this.writeFrameHeader(params.path, params.kind, params.content.length);
    if (params.content.length > 0) {
      await writeChunkToStream(this.plainStream, params.content);
    }

    this.seenPaths.add(params.path);
    this.totalUncompressedBytes += params.content.length;

    const entry: BackupManifestEntry = {
      path: params.path,
      kind: params.kind,
      byteLength: params.content.length,
      sha256,
      ...(typeof params.rowCount === 'number' ? { rowCount: params.rowCount } : {}),
      ...(params.sourceArea ? { sourceArea: params.sourceArea } : {}),
      ...(params.expectedDbSha256 !== undefined ? { expectedDbSha256: params.expectedDbSha256 } : {}),
    };
    this.writtenEntries.push(entry);

    if (params.kind === 'database' && typeof params.rowCount === 'number') {
      const modelName = params.path.slice('db/'.length, -'.ndjson'.length);
      this.tableCounts[modelName] = params.rowCount;
      this.totalRows += params.rowCount;
    } else if (params.kind === 'file') {
      this.fileCount += 1;
      this.totalFileBytes += params.content.length;
    }

    return entry;
  }

  /**
   * Streams a file from disk directly into the encrypted archive in 64 KiB chunks
   * without loading the entire file into memory.
   */
  async writeFileEntryFromDisk(params: {
    path: string;
    diskPath: string;
    byteLength: number;
    sourceArea: 'receipts' | 'branding';
    expectedDbSha256?: string | null;
  }): Promise<BackupManifestEntry> {
    this.assertOpen();
    const pathCheck = validateArchiveEntryPath(params.path, this.companyId);
    if (!pathCheck.valid || pathCheck.kind !== 'file') {
      throw new BackupCryptoError(
        'INVALID_ENTRY_PATH',
        pathCheck.error || `Invalid file entry path "${params.path}".`
      );
    }
    if (this.seenPaths.has(params.path)) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        `Duplicate archive file entry "${params.path}" is not allowed.`
      );
    }

    this.checkLimits(params.path, params.byteLength);

    // Open with O_NOFOLLOW (where supported) to atomically reject symlink swaps (TOCTOU protection)
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let fh: fs.promises.FileHandle | null = null;
    let readStream: fs.ReadStream | null = null;
    const hasher = crypto.createHash('sha256');
    let streamedBytes = 0;

    try {
      try {
        fh = await fs.promises.open(params.diskPath, openFlags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ELOOP') {
          throw new BackupCryptoError(
            'INVALID_ENTRY_PATH',
            `Symbolic link detected while opening "${params.path}" for archiving.`,
            400
          );
        }
        throw err;
      }

      const openedStat = await fh.stat();
      if (!openedStat.isFile()) {
        throw new BackupCryptoError(
          'INVALID_ENTRY_PATH',
          `File "${params.path}" is not a regular file.`,
          400
        );
      }
      if (openedStat.size !== params.byteLength) {
        throw new BackupCryptoError(
          'IO_ERROR',
          `File "${params.path}" size changed before archiving (expected ${params.byteLength}, found ${openedStat.size}).`,
          500
        );
      }

      await this.writeFrameHeader(params.path, 'file', params.byteLength);

      readStream = fh.createReadStream({ highWaterMark: 64 * 1024, autoClose: false });
      for await (const rawChunk of readStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        streamedBytes += chunk.length;
        if (streamedBytes > params.byteLength) {
          throw new BackupCryptoError(
            'IO_ERROR',
            `File "${params.path}" grew while being archived; aborting backup for consistency.`,
            500
          );
        }
        hasher.update(chunk);
        await writeChunkToStream(this.plainStream, chunk);
      }
    } finally {
      if (readStream) {
        readStream.destroy();
      }
      if (fh) {
        await fh.close().catch(() => undefined);
      }
    }

    if (streamedBytes !== params.byteLength) {
      throw new BackupCryptoError(
        'IO_ERROR',
        `File "${params.path}" size changed during archiving (expected ${params.byteLength}, read ${streamedBytes}).`,
        500
      );
    }

    const sha256 = hasher.digest('hex');
    if (params.expectedDbSha256 && sha256 !== params.expectedDbSha256) {
      throw new BackupCryptoError(
        'TAMPERED',
        `File "${params.path}" failed SHA-256 verification while streaming into archive (possible concurrent modification).`,
        500
      );
    }

    this.seenPaths.add(params.path);
    this.totalUncompressedBytes += streamedBytes;
    this.fileCount += 1;
    this.totalFileBytes += streamedBytes;

    const entry: BackupManifestEntry = {
      path: params.path,
      kind: 'file',
      byteLength: streamedBytes,
      sha256,
      sourceArea: params.sourceArea,
      ...(params.expectedDbSha256 !== undefined ? { expectedDbSha256: params.expectedDbSha256 } : {}),
    };
    this.writtenEntries.push(entry);
    return entry;
  }

  /** @internal Called by BackupCryptoService once all data entries have been written. */
  async finalizeWithManifest(metadata: ArchiveWriteMetadata): Promise<BackupArchiveManifest> {
    this.assertOpen();
    this.closed = true;

    const manifest: BackupArchiveManifest = {
      format: BACKUP_ARCHIVE_FORMAT,
      version: BACKUP_ARCHIVE_VERSION,
      backupId: metadata.backupId,
      companyId: metadata.companyId,
      companyCode: metadata.companyCode,
      companyName: metadata.companyName,
      createdAt: metadata.createdAt,
      schemaVersion: metadata.schemaVersion,
      migrationCount: metadata.migrationCount,
      encryptionMode: metadata.encryptionMode || 'PASSPHRASE',
      exportedModels: metadata.exportedModels,
      excludedGlobalModels: metadata.excludedGlobalModels,
      tableCounts: this.tableCounts,
      totalRows: this.totalRows,
      fileCount: this.fileCount,
      totalFileBytes: this.totalFileBytes,
      bankSecretCount: metadata.bankSecretCount,
      entries: this.writtenEntries,
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    if (manifestBuf.length > MAX_MANIFEST_BYTES) {
      throw new BackupCryptoError(
        'LIMIT_EXCEEDED',
        'Backup manifest exceeds maximum permitted byte size.',
        413
      );
    }
    await this.writeFrameHeader('manifest.json', 'manifest', manifestBuf.length);
    await writeChunkToStream(this.plainStream, manifestBuf);
    await writeChunkToStream(this.plainStream, STREAM_END_MAGIC);
    this.plainStream.end();

    return manifest;
  }
}

/**
 * Bounded pass-through Transform enforcing decompression-bomb limits.
 */
function createUncompressedLimitTransform(
  maxBytes: number,
  onBytes: (count: number) => void
): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      onBytes(total);
      if (total > maxBytes) {
        callback(
          new BackupCryptoError(
            'LIMIT_EXCEEDED',
            `Decompressed archive stream exceeded safe ceiling (${maxBytes} bytes). Possible decompression bomb rejected.`,
            413
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * Reads and parses only the unencrypted-but-authenticated header prefix of a `.coreerp-backup` file.
 * Header authenticity is NOT guaranteed until full AES-256-GCM verification succeeds.
 */
export async function readBackupArchiveHeader(archivePath: string): Promise<{
  header: BackupArchiveHeader;
  headerPrefixBuffer: Buffer;
  ciphertextOffset: number;
  fileSizeBytes: number;
}> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(archivePath, 'r');
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw new BackupCryptoError('INVALID_FORMAT', 'Backup archive path is not a regular file.');
    }
    if (stat.size < MIN_ARCHIVE_BYTES) {
      throw new BackupCryptoError('INVALID_FORMAT', 'Backup archive file is truncated or invalid.');
    }

    const fixedPrefix = Buffer.alloc(BACKUP_ARCHIVE_MAGIC.length + 2 + 4);
    const { bytesRead: prefixRead } = await fh.read(fixedPrefix, 0, fixedPrefix.length, 0);
    if (prefixRead !== fixedPrefix.length) {
      throw new BackupCryptoError('INVALID_FORMAT', 'Could not read backup archive prefix.');
    }

    const magic = fixedPrefix.subarray(0, BACKUP_ARCHIVE_MAGIC.length);
    if (!magic.equals(BACKUP_ARCHIVE_MAGIC)) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Invalid backup file signature. Expected CoreERP backup archive.'
      );
    }

    const version = fixedPrefix.readUInt16BE(BACKUP_ARCHIVE_MAGIC.length);
    if (version !== BACKUP_ARCHIVE_VERSION) {
      throw new BackupCryptoError(
        'UNSUPPORTED_VERSION',
        `Unsupported backup archive format version ${version}.`
      );
    }

    const headerLen = fixedPrefix.readUInt32BE(BACKUP_ARCHIVE_MAGIC.length + 2);
    if (headerLen < 2 || headerLen > MAX_HEADER_BYTES) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Backup archive header length is outside permitted bounds.'
      );
    }

    const ciphertextOffset = fixedPrefix.length + headerLen;
    if (ciphertextOffset + GCM_AUTH_TAG_LENGTH >= stat.size) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Backup archive ciphertext payload is missing or truncated.'
      );
    }

    const headerJsonBuf = Buffer.alloc(headerLen);
    const { bytesRead: headerRead } = await fh.read(
      headerJsonBuf,
      0,
      headerLen,
      fixedPrefix.length
    );
    if (headerRead !== headerLen) {
      throw new BackupCryptoError('INVALID_FORMAT', 'Backup archive header is truncated.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(headerJsonBuf.toString('utf8'));
    } catch {
      throw new BackupCryptoError('INVALID_FORMAT', 'Backup archive header JSON is malformed.');
    }

    const h = parsed as Partial<BackupArchiveHeader>;
    if (
      !h ||
      h.format !== BACKUP_ARCHIVE_FORMAT ||
      h.version !== BACKUP_ARCHIVE_VERSION ||
      h.cipher !== 'aes-256-gcm' ||
      h.kdf !== 'scrypt' ||
      h.compression !== 'gzip' ||
      !h.kdfParams ||
      typeof h.saltHex !== 'string' ||
      typeof h.ivHex !== 'string' ||
      typeof h.backupId !== 'string' ||
      typeof h.companyId !== 'string' ||
      !UUID_REGEX.test(h.companyId) ||
      typeof h.companyCode !== 'string' ||
      typeof h.createdAt !== 'string' ||
      typeof h.schemaVersion !== 'string' ||
      typeof h.migrationCount !== 'number'
    ) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Backup archive header is missing required metadata fields.'
      );
    }

    validateScryptParams(h.kdfParams);

    const saltBuf = Buffer.from(h.saltHex, 'hex');
    const ivBuf = Buffer.from(h.ivHex, 'hex');
    if (
      saltBuf.length !== SALT_LENGTH ||
      h.saltHex.length !== SALT_LENGTH * 2 ||
      ivBuf.length !== GCM_IV_LENGTH ||
      h.ivHex.length !== GCM_IV_LENGTH * 2
    ) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Backup archive header contains malformed cryptographic salt or IV.'
      );
    }

    const headerPrefixBuffer = Buffer.concat([fixedPrefix, headerJsonBuf]);
    return {
      header: h as BackupArchiveHeader,
      headerPrefixBuffer,
      ciphertextOffset,
      fileSizeBytes: stat.size,
    };
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

export class BackupCryptoService {
  /**
   * Streams backup entries through gzip + AES-256-GCM directly to an exclusive output file
   * (`wx`, mode `0o600`). Plaintext never touches disk.
   */
  static async writeEncryptedArchive(params: {
    outputPath: string;
    passphrase: string;
    metadata: ArchiveWriteMetadata;
    limits?: Partial<BackupArchiveLimits>;
    writeEntries: (writer: EncryptedArchiveEntryWriter) => Promise<void>;
  }): Promise<ArchiveWriteResult> {
    validateBackupPassphrase(params.passphrase);
    if (!UUID_REGEX.test(params.metadata.companyId)) {
      throw new BackupCryptoError('INVALID_FORMAT', 'Invalid companyId for encrypted backup.');
    }

    const limits: BackupArchiveLimits = {
      ...DEFAULT_BACKUP_ARCHIVE_LIMITS,
      ...params.limits,
    };

    if (params.metadata.kdfParamsOverride && !isTestRuntimeEnvironment()) {
      const overrideN = params.metadata.kdfParamsOverride.N;
      const overrideR = params.metadata.kdfParamsOverride.r;
      if (
        (overrideN !== undefined && overrideN < MIN_PROD_SCRYPT_N) ||
        (overrideR !== undefined && overrideR < MIN_PROD_SCRYPT_R)
      ) {
        throw new BackupCryptoError(
          'INVALID_FORMAT',
          `Weak scrypt KDF override is prohibited outside test mode (minimum N=${MIN_PROD_SCRYPT_N}, r=${MIN_PROD_SCRYPT_R}).`,
          400
        );
      }
    }

    const kdfParams: BackupScryptParams = {
      N: params.metadata.kdfParamsOverride?.N ?? DEFAULT_SCRYPT_PARAMS.N,
      r: params.metadata.kdfParamsOverride?.r ?? DEFAULT_SCRYPT_PARAMS.r,
      p: params.metadata.kdfParamsOverride?.p ?? DEFAULT_SCRYPT_PARAMS.p,
      keyLen: DERIVED_KEY_LENGTH,
    };
    validateScryptParams(kdfParams);

    const salt = crypto.randomBytes(SALT_LENGTH);
    const iv = crypto.randomBytes(GCM_IV_LENGTH);

    const header: BackupArchiveHeader = {
      format: BACKUP_ARCHIVE_FORMAT,
      version: BACKUP_ARCHIVE_VERSION,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      kdfParams,
      saltHex: salt.toString('hex'),
      ivHex: iv.toString('hex'),
      compression: 'gzip',
      backupId: params.metadata.backupId,
      companyId: params.metadata.companyId,
      companyCode: params.metadata.companyCode,
      createdAt: params.metadata.createdAt,
      schemaVersion: params.metadata.schemaVersion,
      migrationCount: params.metadata.migrationCount,
      encryptionMode: params.metadata.encryptionMode || 'PASSPHRASE',
    };

    const headerJsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
    if (headerJsonBuf.length > MAX_HEADER_BYTES) {
      throw new BackupCryptoError(
        'INVALID_FORMAT',
        'Generated backup archive header exceeds maximum permitted size.'
      );
    }

    const fixedPrefix = Buffer.alloc(BACKUP_ARCHIVE_MAGIC.length + 2 + 4);
    BACKUP_ARCHIVE_MAGIC.copy(fixedPrefix, 0);
    fixedPrefix.writeUInt16BE(BACKUP_ARCHIVE_VERSION, BACKUP_ARCHIVE_MAGIC.length);
    fixedPrefix.writeUInt32BE(headerJsonBuf.length, BACKUP_ARCHIVE_MAGIC.length + 2);
    const headerPrefixBuffer = Buffer.concat([fixedPrefix, headerJsonBuf]);

    const derivedKey = await deriveArchiveKey(params.passphrase, salt, kdfParams);
    let fd: number | null = null;
    let fileCreated = false;
    let writeEntriesThrown: unknown = null;

    try {
      // Exclusive file creation (O_CREAT | O_EXCL) with restrictive 0o600 permissions:
      // never overwrites an existing archive file.
      fd = fs.openSync(params.outputPath, 'wx', 0o600);
      fileCreated = true;

      const outerHasher = crypto.createHash('sha256');
      let totalArchiveBytes = 0;

      // Write authenticated header prefix
      fs.writeSync(fd, headerPrefixBuffer);
      outerHasher.update(headerPrefixBuffer);
      totalArchiveBytes += headerPrefixBuffer.length;

      const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv, {
        authTagLength: GCM_AUTH_TAG_LENGTH,
      });
      cipher.setAAD(headerPrefixBuffer);

      const gzip = zlib.createGzip({ level: 6 });
      const plainStream = new PassThrough();

      const fileOutStream = fs.createWriteStream('', {
        fd,
        autoClose: false,
      });

      const archiveSizeGuard = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          totalArchiveBytes += chunk.length;
          if (totalArchiveBytes + GCM_AUTH_TAG_LENGTH > limits.maxArchiveBytes) {
            cb(
              new BackupCryptoError(
                'LIMIT_EXCEEDED',
                `Encrypted backup archive exceeded maximum permitted size (${limits.maxArchiveBytes} bytes).`,
                413
              )
            );
            return;
          }
          outerHasher.update(chunk);
          cb(null, chunk);
        },
      });

      const pipelinePromise = pipeline(plainStream, gzip, cipher, archiveSizeGuard, fileOutStream);

      const entryWriter = new EncryptedArchiveEntryWriter(
        plainStream,
        params.metadata.companyId,
        limits
      );

      let manifest: BackupArchiveManifest;
      try {
        await params.writeEntries(entryWriter);
        manifest = await entryWriter.finalizeWithManifest(params.metadata);
      } catch (err) {
        writeEntriesThrown = err;
        plainStream.destroy(err instanceof Error ? err : new Error(String(err)));
        await pipelinePromise.catch(() => undefined);
        throw err;
      }

      await pipelinePromise;

      const authTag = cipher.getAuthTag();
      if (authTag.length !== GCM_AUTH_TAG_LENGTH) {
        throw new BackupCryptoError('IO_ERROR', 'Unexpected AES-256-GCM authentication tag length.', 500);
      }

      fs.writeSync(fd, authTag);
      outerHasher.update(authTag);
      totalArchiveBytes += authTag.length;

      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      return {
        header,
        manifest,
        archiveSizeBytes: totalArchiveBytes,
        archiveSha256: outerHasher.digest('hex'),
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error on rollback
        }
        fd = null;
      }
      if (fileCreated) {
        await fs.promises.unlink(params.outputPath).catch(() => undefined);
      }
      if (err instanceof BackupCryptoError) {
        throw err;
      }
      if (
        err === writeEntriesThrown &&
        err instanceof Error &&
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
      ) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new BackupCryptoError(
          'IO_ERROR',
          'Refusing to overwrite an existing backup archive file.',
          409
        );
      }
      throw new BackupCryptoError(
        'IO_ERROR',
        `Encrypted backup write failed: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    } finally {
      derivedKey.fill(0);
    }
  }

  /**
   * Streams and cryptographically verifies a `.coreerp-backup` archive without writing
   * plaintext to disk or buffering large file entries in memory.
   *
   * Optionally collects decrypted entry buffers when `collectEntries: true` (for small
   * archives in verification/testing; never use `collectEntries: true` on huge archives).
   */
  static async verifyArchive(params: {
    archivePath: string;
    passphrase: string;
    expectedCompanyId?: string;
    limits?: Partial<BackupArchiveLimits>;
    collectEntries?: boolean;
  }): Promise<ArchiveVerificationResult & { entries?: Map<string, DecryptedEntryRecord> }> {
    validateBackupPassphrase(params.passphrase);

    const limits: BackupArchiveLimits = {
      ...DEFAULT_BACKUP_ARCHIVE_LIMITS,
      ...params.limits,
    };

    const { header, headerPrefixBuffer, ciphertextOffset, fileSizeBytes } =
      await readBackupArchiveHeader(params.archivePath);

    if (fileSizeBytes > limits.maxArchiveBytes) {
      throw new BackupCryptoError(
        'LIMIT_EXCEEDED',
        `Backup archive size (${fileSizeBytes} bytes) exceeds maximum allowed limit (${limits.maxArchiveBytes} bytes).`,
        413
      );
    }

    if (params.expectedCompanyId && header.companyId !== params.expectedCompanyId) {
      throw new BackupCryptoError(
        'MANIFEST_MISMATCH',
        'Backup archive belongs to a different company and cannot be accessed under this company scope.',
        403
      );
    }

    // Read trailing 16-byte GCM authentication tag and compute full outer SHA-256
    const authTag = Buffer.alloc(GCM_AUTH_TAG_LENGTH);
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(params.archivePath, 'r');
      const { bytesRead } = await fh.read(
        authTag,
        0,
        GCM_AUTH_TAG_LENGTH,
        fileSizeBytes - GCM_AUTH_TAG_LENGTH
      );
      if (bytesRead !== GCM_AUTH_TAG_LENGTH) {
        throw new BackupCryptoError('INVALID_FORMAT', 'Failed to read GCM authentication tag.');
      }
    } finally {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
    }

    const salt = Buffer.from(header.saltHex, 'hex');
    const iv = Buffer.from(header.ivHex, 'hex');
    const derivedKey = await deriveArchiveKey(params.passphrase, salt, header.kdfParams);

    try {
      // PASS 1 (Authenticate-Before-Decompress):
      // Stream ciphertext through AES-256-GCM strictly to verify the authenticated header (AAD),
      // full ciphertext integrity, and trailing 16-byte auth tag BEFORE a single decrypted byte
      // is ever exposed to zlib/gunzip or the framed entry parser. Simultaneously compute the
      // outer archive SHA-256 and ciphertext SHA-256 to prevent TOCTOU swaps before Pass 2.
      const outerHasher = crypto.createHash('sha256');
      outerHasher.update(headerPrefixBuffer);
      const pass1CipherHasher = crypto.createHash('sha256');

      const authOnlyDecipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv, {
        authTagLength: GCM_AUTH_TAG_LENGTH,
      });
      authOnlyDecipher.setAAD(headerPrefixBuffer);
      authOnlyDecipher.setAuthTag(authTag);

      const expectedCipherBytes = fileSizeBytes - GCM_AUTH_TAG_LENGTH - ciphertextOffset;
      let pass1CipherBytes = 0;

      const pass1Stream = fs.createReadStream(params.archivePath, {
        start: ciphertextOffset,
        end: fileSizeBytes - GCM_AUTH_TAG_LENGTH - 1,
        highWaterMark: 64 * 1024,
      });

      try {
        for await (const rawChunk of pass1Stream) {
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          pass1CipherBytes += chunk.length;
          outerHasher.update(chunk);
          pass1CipherHasher.update(chunk);
          // Discard unauthenticated output bytes immediately without decompressing or parsing
          const discarded = authOnlyDecipher.update(chunk);
          if (discarded.length > 0) {
            discarded.fill(0);
          }
        }
        if (pass1CipherBytes !== expectedCipherBytes) {
          throw new BackupCryptoError(
            'TAMPERED',
            'Backup archive size changed during cryptographic authentication.',
            400
          );
        }
        const finalDiscarded = authOnlyDecipher.final();
        if (finalDiscarded.length > 0) {
          finalDiscarded.fill(0);
        }
      } catch (err) {
        if (err instanceof BackupCryptoError) {
          throw err;
        }
        throw new BackupCryptoError(
          'AUTH_FAILED',
          'Backup decryption authentication failed. Wrong passphrase or tampered archive.',
          401
        );
      } finally {
        pass1Stream.destroy();
      }

      outerHasher.update(authTag);
      const outerSha256 = outerHasher.digest('hex');
      const pass1CipherSha256 = pass1CipherHasher.digest('hex');

      // PASS 2 (Authenticated Decompression & Frame Parsing):
      // Only reached after AES-256-GCM authentication succeeded over the entire ciphertext.
      const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, iv, {
        authTagLength: GCM_AUTH_TAG_LENGTH,
      });
      decipher.setAAD(headerPrefixBuffer);
      decipher.setAuthTag(authTag);

      const gunzip = zlib.createGunzip();
      let uncompressedBytes = 0;
      const bombGuard = createUncompressedLimitTransform(limits.maxUncompressedBytes, (n) => {
        uncompressedBytes = n;
      });

      const pass2CipherHasher = crypto.createHash('sha256');
      const toctouHashGuard = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          pass2CipherHasher.update(chunk);
          cb(null, chunk);
        },
      });

      const ciphertextStream = fs.createReadStream(params.archivePath, {
        start: ciphertextOffset,
        end: fileSizeBytes - GCM_AUTH_TAG_LENGTH - 1,
        highWaterMark: 64 * 1024,
      });

      const decryptedPlainStream = new PassThrough();
      const pipelinePromise = pipeline(
        ciphertextStream,
        toctouHashGuard,
        decipher,
        gunzip,
        bombGuard,
        decryptedPlainStream
      );

      const parsedStatePromise = this.parseFramedEntryStream(
        decryptedPlainStream,
        header.companyId,
        limits,
        Boolean(params.collectEntries)
      );

      let parsedState: ParsedStreamResult;
      try {
        const [, state] = await Promise.all([pipelinePromise, parsedStatePromise]);
        parsedState = state;
      } catch (err) {
        // Ensure both promises settle cleanly without unhandled rejections
        await Promise.allSettled([pipelinePromise, parsedStatePromise]);

        if (err instanceof BackupCryptoError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg.includes('Unsupported state or unable to authenticate data') ||
          msg.includes('bad decrypt')
        ) {
          throw new BackupCryptoError(
            'AUTH_FAILED',
            'Backup decryption authentication failed. Wrong passphrase or tampered archive.',
            401
          );
        }
        if (msg.includes('incorrect header check') || msg.includes('unexpected end of file')) {
          throw new BackupCryptoError(
            'TAMPERED',
            'Backup archive stream is corrupted or tampered.',
            400
          );
        }
        throw new BackupCryptoError('TAMPERED', `Backup verification failed: ${msg}`, 400);
      }

      if (pass2CipherHasher.digest('hex') !== pass1CipherSha256) {
        throw new BackupCryptoError(
          'TAMPERED',
          'Backup archive ciphertext changed on disk between authentication and decompression.',
          400
        );
      }

      if (!parsedState.reachedEndSentinel) {
        throw new BackupCryptoError(
          'TAMPERED',
          'Backup archive stream ended without a valid end-of-archive sentinel.'
        );
      }

      if (!parsedState.manifestBuffer) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          'Backup archive is missing required manifest.json.'
        );
      }

      let manifest: BackupArchiveManifest;
      try {
        manifest = JSON.parse(parsedState.manifestBuffer.toString('utf8')) as BackupArchiveManifest;
      } catch {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          'Backup archive manifest.json is malformed JSON.'
        );
      }

      this.verifyManifestConsistency(header, manifest, parsedState.observedEntries);

      return {
        valid: true,
        header,
        manifest,
        archiveSizeBytes: fileSizeBytes,
        archiveSha256: outerSha256,
        verifiedEntryCount: parsedState.observedEntries.size,
        uncompressedBytes,
        ...(params.collectEntries ? { entries: parsedState.collectedEntries } : {}),
      };
    } finally {
      derivedKey.fill(0);
    }
  }

  private static verifyManifestConsistency(
    header: BackupArchiveHeader,
    manifest: BackupArchiveManifest,
    observedEntries: Map<string, { kind: BackupEntryKind; byteLength: number; sha256: string }>
  ): void {
    if (
      manifest.format !== BACKUP_ARCHIVE_FORMAT ||
      manifest.version !== header.version ||
      manifest.backupId !== header.backupId ||
      manifest.companyId !== header.companyId ||
      manifest.companyCode !== header.companyCode ||
      manifest.createdAt !== header.createdAt ||
      manifest.encryptionMode !== header.encryptionMode ||
      manifest.schemaVersion !== header.schemaVersion ||
      manifest.migrationCount !== header.migrationCount ||
      !Array.isArray(manifest.entries)
    ) {
      throw new BackupCryptoError(
        'MANIFEST_MISMATCH',
        'Backup manifest metadata does not match the authenticated archive header.'
      );
    }

    const declaredPaths = new Set<string>();
    for (const declared of manifest.entries) {
      if (declaredPaths.has(declared.path)) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `Duplicate manifest entry declared: "${declared.path}".`
        );
      }
      declaredPaths.add(declared.path);

      const observed = observedEntries.get(declared.path);
      if (!observed) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `Manifest declares entry "${declared.path}" which is missing from the archive.`
        );
      }
      if (observed.kind !== declared.kind) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `Manifest kind mismatch for entry "${declared.path}".`
        );
      }
      if (observed.byteLength !== declared.byteLength) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `Byte length mismatch for entry "${declared.path}".`
        );
      }
      if (observed.sha256 !== declared.sha256) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `SHA-256 integrity mismatch for entry "${declared.path}".`
        );
      }
    }

    for (const observedPath of observedEntries.keys()) {
      if (!declaredPaths.has(observedPath)) {
        throw new BackupCryptoError(
          'MANIFEST_MISMATCH',
          `Archive contains undeclared entry "${observedPath}" not listed in manifest.json.`
        );
      }
    }
  }

  private static async parseFramedEntryStream(
    stream: Readable,
    companyId: string,
    limits: BackupArchiveLimits,
    collectEntries: boolean
  ): Promise<ParsedStreamResult> {
    const observedEntries = new Map<
      string,
      { kind: BackupEntryKind; byteLength: number; sha256: string }
    >();
    const collectedEntries = new Map<string, DecryptedEntryRecord>();
    let manifestBuffer: Buffer | null = null;
    let reachedEndSentinel = false;
    let entryCount = 0;

    type ParserPhase = 'FRAME_MAGIC' | 'META_LEN' | 'META_BODY' | 'PAYLOAD' | 'AFTER_END';
    let phase: ParserPhase = 'FRAME_MAGIC';
    let pending: Buffer = Buffer.alloc(0);
    let expectedMetaLen = 0;
    let currentMeta: { path: string; kind: BackupEntryKind; byteLength: number } | null = null;
    let payloadRemaining = 0;
    let currentHasher: crypto.Hash | null = null;
    let currentBuffers: Buffer[] = [];

    const finishCurrentEntry = () => {
      if (!currentMeta || !currentHasher) {
        throw new BackupCryptoError('TAMPERED', 'Internal parser state mismatch.');
      }
      const sha256 = currentHasher.digest('hex');
      if (currentMeta.kind === 'manifest') {
        if (manifestBuffer !== null) {
          throw new BackupCryptoError('MANIFEST_MISMATCH', 'Duplicate manifest.json entry found.');
        }
        manifestBuffer = Buffer.concat(currentBuffers);
      } else {
        if (observedEntries.has(currentMeta.path)) {
          throw new BackupCryptoError(
            'MANIFEST_MISMATCH',
            `Duplicate archive entry "${currentMeta.path}" detected.`
          );
        }
        observedEntries.set(currentMeta.path, {
          kind: currentMeta.kind,
          byteLength: currentMeta.byteLength,
          sha256,
        });
        if (collectEntries) {
          collectedEntries.set(currentMeta.path, {
            path: currentMeta.path,
            kind: currentMeta.kind,
            byteLength: currentMeta.byteLength,
            sha256,
            content: Buffer.concat(currentBuffers),
          });
        }
      }
      currentMeta = null;
      currentHasher = null;
      currentBuffers = [];
      phase = 'FRAME_MAGIC';
    };

    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;

      let offset = 0;
      while (offset < chunk.length) {
        if (phase === 'AFTER_END') {
          throw new BackupCryptoError(
            'TAMPERED',
            'Unexpected trailing bytes after end-of-archive sentinel.'
          );
        }

        if (phase === 'PAYLOAD') {
          const take = Math.min(payloadRemaining, chunk.length - offset);
          const slice = chunk.subarray(offset, offset + take);
          currentHasher!.update(slice);
          if (currentMeta!.kind === 'manifest' || collectEntries) {
            currentBuffers.push(Buffer.from(slice));
          }
          offset += take;
          payloadRemaining -= take;
          if (payloadRemaining === 0) {
            finishCurrentEntry();
          }
          continue;
        }

        // Accumulate into small header buffer for FRAME_MAGIC (4B), META_LEN (4B), or META_BODY
        const needed =
          phase === 'FRAME_MAGIC'
            ? 4
            : phase === 'META_LEN'
              ? 4
              : expectedMetaLen;

        const missing = needed - pending.length;
        const take = Math.min(missing, chunk.length - offset);
        pending =
          pending.length === 0
            ? Buffer.from(chunk.subarray(offset, offset + take))
            : Buffer.concat([pending, chunk.subarray(offset, offset + take)]);
        offset += take;

        if (pending.length < needed) {
          break;
        }

        if (phase === 'FRAME_MAGIC') {
          if (pending.equals(STREAM_END_MAGIC)) {
            reachedEndSentinel = true;
            pending = Buffer.alloc(0);
            phase = 'AFTER_END';
            continue;
          }
          if (!pending.equals(ENTRY_FRAME_MAGIC)) {
            throw new BackupCryptoError('TAMPERED', 'Corrupted frame header in backup stream.');
          }
          pending = Buffer.alloc(0);
          phase = 'META_LEN';
          continue;
        }

        if (phase === 'META_LEN') {
          expectedMetaLen = pending.readUInt32BE(0);
          if (expectedMetaLen < 2 || expectedMetaLen > MAX_ENTRY_META_BYTES) {
            throw new BackupCryptoError(
              'INVALID_FORMAT',
              'Entry metadata length is outside allowed bounds.'
            );
          }
          pending = Buffer.alloc(0);
          phase = 'META_BODY';
          continue;
        }

        if (phase === 'META_BODY') {
          let metaRaw: unknown;
          try {
            metaRaw = JSON.parse(pending.toString('utf8'));
          } catch {
            throw new BackupCryptoError('TAMPERED', 'Malformed entry metadata JSON in archive.');
          }
          pending = Buffer.alloc(0);

          const m = metaRaw as { path?: unknown; kind?: unknown; byteLength?: unknown };
          if (
            typeof m?.path !== 'string' ||
            typeof m?.kind !== 'string' ||
            typeof m?.byteLength !== 'number' ||
            !Number.isSafeInteger(m.byteLength) ||
            m.byteLength < 0
          ) {
            throw new BackupCryptoError('INVALID_FORMAT', 'Invalid entry metadata structure.');
          }

          const pathCheck = validateArchiveEntryPath(m.path, companyId);
          if (!pathCheck.valid || pathCheck.kind !== m.kind) {
            throw new BackupCryptoError(
              'INVALID_ENTRY_PATH',
              pathCheck.error || `Rejected invalid archive entry "${m.path}".`
            );
          }

          if (m.kind !== 'manifest') {
            entryCount += 1;
            if (entryCount > limits.maxEntries) {
              throw new BackupCryptoError(
                'LIMIT_EXCEEDED',
                `Archive entry count exceeded maximum allowed limit (${limits.maxEntries}).`,
                413
              );
            }
            if (m.byteLength > limits.maxEntryBytes) {
              throw new BackupCryptoError(
                'LIMIT_EXCEEDED',
                `Archive entry "${m.path}" exceeded maximum entry size (${limits.maxEntryBytes} bytes).`,
                413
              );
            }
          } else if (m.byteLength > MAX_MANIFEST_BYTES) {
            throw new BackupCryptoError(
              'LIMIT_EXCEEDED',
              'Archive manifest exceeds maximum permitted byte size.',
              413
            );
          }

          currentMeta = {
            path: m.path,
            kind: m.kind as BackupEntryKind,
            byteLength: m.byteLength,
          };
          currentHasher = crypto.createHash('sha256');
          currentBuffers = [];
          payloadRemaining = m.byteLength;

          if (payloadRemaining === 0) {
            finishCurrentEntry();
          } else {
            phase = 'PAYLOAD';
          }
        }
      }
    }

    if (phase !== 'AFTER_END' || pending.length > 0 || currentMeta !== null) {
      throw new BackupCryptoError(
        'TAMPERED',
        'Backup archive stream ended unexpectedly before completion.'
      );
    }

    return {
      observedEntries,
      collectedEntries,
      manifestBuffer,
      reachedEndSentinel,
    };
  }

  static async computeFileSha256(filePath: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    try {
      for await (const chunk of rs) {
        hash.update(chunk);
      }
      return hash.digest('hex');
    } finally {
      rs.destroy();
    }
  }
}

interface ParsedStreamResult {
  observedEntries: Map<string, { kind: BackupEntryKind; byteLength: number; sha256: string }>;
  collectedEntries: Map<string, DecryptedEntryRecord>;
  manifestBuffer: Buffer | null;
  reachedEndSentinel: boolean;
}
