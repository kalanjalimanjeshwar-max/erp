import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BACKUP_ARCHIVE_MAGIC,
} from '../security/backup-crypto.service.js';
import { BackupStorageRootConfig, BackupStorageService } from './backup-storage.service.js';

/**
 * CoreERP Phase 11D — Streaming Multipart Backup Upload Staging Service
 *
 * Security invariants:
 * - Streams `multipart/form-data` directly to isolated `<storageRoot>/.backup-uploads/`
 *   with `0o600` exclusive temp files (`wx` / never follows symlinks).
 * - Never writes uploaded bytes into live company storage (`receipts/`, `branding/`, `backups/`).
 * - Never buffers the entire backup archive in memory (constant bounded overlap buffer).
 * - Enforces configurable maximum archive size (`BACKUP_MAX_UPLOAD_MB` / `BACKUP_MAX_ARCHIVE_MB`).
 * - Validates `.coreerp-backup` filename extension & `CERPBAK\0` magic signature immediately.
 * - Rejects multiple file parts, oversized form fields, duplicate/missing boundaries, and malformed bodies.
 * - Always cleans temporary upload files on abort, error, validation failure, or completion.
 */

export const DEFAULT_MAX_BACKUP_UPLOAD_MB = 512;
const MIN_ALLOWED_UPLOAD_MB = 1;
const MAX_ALLOWED_UPLOAD_MB = 2048;
const MAX_TEXT_FIELD_BYTES = 4 * 1024;
const MAX_TEXT_FIELDS = 16;
const MAX_PART_HEADER_BYTES = 8 * 1024;
const BACKUP_UPLOAD_STAGING_DIR_NAME = '.backup-uploads';
const SAFE_UPLOAD_BASENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const BOUNDARY_TOKEN_REGEX = /^[A-Za-z0-9'()+_,-./:=?]{1,70}$/;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');

export type BackupUploadErrorCode =
  | 'INVALID_CONTENT_TYPE'
  | 'MALFORMED_MULTIPART'
  | 'INVALID_FILE_TYPE'
  | 'INVALID_BACKUP_SIGNATURE'
  | 'UPLOAD_TOO_LARGE'
  | 'EMPTY_UPLOAD'
  | 'MISSING_FILE'
  | 'UPLOAD_ABORTED'
  | 'SYMLINK_REJECTED'
  | 'UPLOAD_IO_ERROR';

export class BackupUploadError extends Error {
  public readonly code: BackupUploadErrorCode;
  public readonly statusCode: number;

  constructor(code: BackupUploadErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'BackupUploadError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface StagedBackupUpload {
  tempFilePath: string;
  originalFileName: string;
  sizeBytes: number;
  sha256: string;
  fields: Record<string, string>;
  cleanup: () => Promise<void>;
}

export function resolveMaxBackupUploadBytes(overrideBytes?: number): number {
  if (
    typeof overrideBytes === 'number' &&
    Number.isFinite(overrideBytes) &&
    overrideBytes > 0
  ) {
    return Math.floor(overrideBytes);
  }
  const rawMb = process.env.BACKUP_MAX_UPLOAD_MB || process.env.BACKUP_MAX_ARCHIVE_MB;
  if (rawMb && rawMb.trim()) {
    const parsed = Number(rawMb.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      const clampedMb = Math.min(Math.max(parsed, MIN_ALLOWED_UPLOAD_MB), MAX_ALLOWED_UPLOAD_MB);
      return Math.floor(clampedMb * 1024 * 1024);
    }
  }
  return DEFAULT_MAX_BACKUP_UPLOAD_MB * 1024 * 1024;
}

/**
 * Sanitizes a filename for HTTP `Content-Disposition: attachment` headers.
 * Strips directory components, quotes, CR/LF, control chars, and non-ASCII hazards.
 */
export function sanitizeDownloadFileName(rawName: string | null | undefined): string {
  const base = path.basename(String(rawName || 'backup.coreerp-backup').replace(/\\/g, '/'));
  const stripped = base
    .replace(/[\r\n\0-\x1f\x7f"';/\\<>:|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = stripped.length > 0 ? stripped.slice(0, 200) : 'backup.coreerp-backup';
  return safe.toLowerCase().endsWith(BACKUP_ARCHIVE_EXTENSION)
    ? safe
    : `${safe}${BACKUP_ARCHIVE_EXTENSION}`;
}

export function buildContentDispositionAttachment(rawFileName: string): string {
  const safeName = sanitizeDownloadFileName(rawFileName);
  const asciiFallback = safeName.replace(/[^A-Za-z0-9._-]/g, '_');
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function validateSafeUploadFileName(rawName: string | null | undefined): string {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new BackupUploadError('INVALID_FILE_TYPE', 'Uploaded backup filename is missing.', 400);
  }
  if (rawName.includes('\0') || /[\r\n]/.test(rawName)) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      'Uploaded backup filename contains forbidden control characters.',
      400
    );
  }
  const normalizedSlash = rawName.replace(/\\/g, '/');
  const base = path.basename(normalizedSlash);
  if (
    !base ||
    base === '.' ||
    base === '..' ||
    base.startsWith('.') ||
    base.includes('..') ||
    !SAFE_UPLOAD_BASENAME_REGEX.test(base)
  ) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      'Uploaded backup filename is invalid or contains unsafe characters.',
      400
    );
  }
  if (!base.toLowerCase().endsWith(BACKUP_ARCHIVE_EXTENSION)) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      `Only encrypted CoreERP backup files (${BACKUP_ARCHIVE_EXTENSION}) are accepted.`,
      400
    );
  }
  return base;
}

function parseMultipartBoundary(contentTypeHeader: string | undefined): string {
  if (typeof contentTypeHeader !== 'string' || !contentTypeHeader.trim()) {
    throw new BackupUploadError(
      'INVALID_CONTENT_TYPE',
      'Upload request must use multipart/form-data.',
      415
    );
  }
  const [mediaType, ...paramParts] = contentTypeHeader.split(';');
  if (mediaType.trim().toLowerCase() !== 'multipart/form-data') {
    throw new BackupUploadError(
      'INVALID_CONTENT_TYPE',
      'Upload request must use multipart/form-data.',
      415
    );
  }
  for (const part of paramParts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    if (key !== 'boundary') continue;
    let value = part.slice(eqIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (!BOUNDARY_TOKEN_REGEX.test(value)) {
      throw new BackupUploadError(
        'MALFORMED_MULTIPART',
        'Invalid multipart/form-data boundary parameter.',
        400
      );
    }
    return value;
  }
  throw new BackupUploadError(
    'MALFORMED_MULTIPART',
    'Missing multipart/form-data boundary parameter.',
    400
  );
}

function parsePartDisposition(headerBlock: string): {
  fieldName: string;
  fileName: string | null;
} {
  const lines = headerBlock.split('\r\n');
  let dispositionLine: string | null = null;
  for (const line of lines) {
    if (line.toLowerCase().startsWith('content-disposition:')) {
      dispositionLine = line.slice('content-disposition:'.length).trim();
      break;
    }
  }
  if (!dispositionLine || !dispositionLine.toLowerCase().startsWith('form-data')) {
    throw new BackupUploadError(
      'MALFORMED_MULTIPART',
      'Multipart section is missing a valid Content-Disposition: form-data header.',
      400
    );
  }

  const nameMatch = dispositionLine.match(/;\s*name="([^"]+)"/i);
  if (!nameMatch || !nameMatch[1]) {
    throw new BackupUploadError(
      'MALFORMED_MULTIPART',
      'Multipart section is missing a form field name.',
      400
    );
  }
  const fieldName = nameMatch[1];

  const fileNameStarMatch = dispositionLine.match(/;\s*filename\*=UTF-8''([^;\r\n]+)/i);
  if (fileNameStarMatch && fileNameStarMatch[1]) {
    try {
      return { fieldName, fileName: decodeURIComponent(fileNameStarMatch[1].trim()) };
    } catch {
      throw new BackupUploadError(
        'INVALID_FILE_TYPE',
        'Uploaded backup filename encoding is invalid.',
        400
      );
    }
  }

  const fileNameMatch = dispositionLine.match(/;\s*filename="([^"]*)"/i);
  return {
    fieldName,
    fileName: fileNameMatch ? fileNameMatch[1] : null,
  };
}

export class BackupUploadStagingService {
  static getStagingDir(storageConfig?: BackupStorageRootConfig): string {
    const { storageRoot } = BackupStorageService.resolveStorageRoots(storageConfig);
    return BackupStorageService.ensureContainedPath(
      storageRoot,
      path.join(storageRoot, BACKUP_UPLOAD_STAGING_DIR_NAME)
    );
  }

  static async ensureStagingDir(storageConfig?: BackupStorageRootConfig): Promise<string> {
    const dir = this.getStagingDir(storageConfig);
    try {
      const existing = await fs.promises.lstat(dir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new BackupUploadError(
          'SYMLINK_REJECTED',
          'Backup upload staging directory cannot be a symlink or non-directory.',
          500
        );
      }
      return dir;
    } catch (err) {
      if (err instanceof BackupUploadError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new BackupUploadError(
          'UPLOAD_IO_ERROR',
          'Unable to access isolated backup upload staging directory.',
          500
        );
      }
    }
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  static async safeUnlinkStagedFile(
    tempFilePath: string,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    const stagingDir = this.getStagingDir(storageConfig);
    let contained: string;
    try {
      contained = BackupStorageService.ensureContainedPath(stagingDir, tempFilePath);
    } catch {
      return;
    }
    try {
      const st = await fs.promises.lstat(contained);
      if (!st.isSymbolicLink() && st.isFile()) {
        await fs.promises.unlink(contained);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.error('[BackupUploadStagingService] Failed to delete temporary upload file.');
      }
    }
  }

  /**
   * Removes orphaned temporary upload files older than `maxAgeMs`.
   */
  static async cleanupStaleUploads(
    maxAgeMs = 60 * 60 * 1000,
    storageConfig?: BackupStorageRootConfig
  ): Promise<number> {
    const stagingDir = this.getStagingDir(storageConfig);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(stagingDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith(BACKUP_ARCHIVE_EXTENSION)) continue;
      const fullPath = BackupStorageService.ensureContainedPath(
        stagingDir,
        path.join(stagingDir, entry.name)
      );
      try {
        const st = await fs.promises.lstat(fullPath);
        if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoff) {
          await fs.promises.unlink(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore transient race
      }
    }
    return removed;
  }

  /**
   * Streams a single `.coreerp-backup` file + bounded text fields from a `multipart/form-data`
   * request into `<storageRoot>/.backup-uploads/<uuid>.coreerp-backup` without buffering the
   * archive in memory.
   */
  static async streamMultipartBackupUpload(
    req: Request,
    options?: {
      storageConfig?: BackupStorageRootConfig;
      maxFileBytes?: number;
      expectedFileFieldName?: string;
    }
  ): Promise<StagedBackupUpload> {
    const boundary = parseMultipartBoundary(req.headers['content-type']);
    const maxFileBytes = resolveMaxBackupUploadBytes(options?.maxFileBytes);
    const stagingDir = await this.ensureStagingDir(options?.storageConfig);

    // Quick fail-fast for obviously oversized Content-Length before streaming
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string' && rawContentLength.trim()) {
      const parsedLen = Number(rawContentLength.trim());
      // Allow up to 64 KiB of multipart framing + form fields overhead
      if (Number.isFinite(parsedLen) && parsedLen > maxFileBytes + 64 * 1024) {
        req.resume();
        throw new BackupUploadError(
          'UPLOAD_TOO_LARGE',
          `Backup upload exceeds the maximum permitted size of ${Math.round(maxFileBytes / (1024 * 1024))} MB.`,
          413
        );
      }
    }

    const tempFilePath = BackupStorageService.ensureContainedPath(
      stagingDir,
      path.join(stagingDir, `upload-${crypto.randomUUID()}${BACKUP_ARCHIVE_EXTENSION}`)
    );

    const firstBoundary = Buffer.from(`--${boundary}`, 'ascii');
    const delimiter = Buffer.from(`\r\n--${boundary}`, 'ascii');

    type ParserState = 'PREAMBLE' | 'HEADERS' | 'BODY' | 'AFTER_BOUNDARY' | 'DONE';
    let state: ParserState = 'PREAMBLE';
    let buffer: Buffer = Buffer.alloc(0);

    const fields: Record<string, string> = {};
    let fieldCount = 0;

    let currentFieldName = '';
    let currentIsFile = false;
    let currentFieldChunks: Buffer[] = [];
    let currentFieldBytes = 0;

    let sawFile = false;
    let originalFileName: string | null = null;
    let fileHandle: fs.promises.FileHandle | null = null;
    let pendingOpen: Promise<fs.promises.FileHandle> | null = null;
    let pendingWrite: Promise<void> | null = null;
    let fileSizeBytes = 0;
    const sha256Hasher = crypto.createHash('sha256');
    let magicProbe = Buffer.alloc(0);
    let magicValidated = false;
    let cleanupStarted = false;
    let cleanupPromise: Promise<void> | null = null;
    let requestAborted = false;

    const onRequestAborted = () => {
      requestAborted = true;
    };
    req.once('aborted', onRequestAborted);

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) {
        return cleanupPromise;
      }
      cleanupStarted = true;
      cleanupPromise = (async () => {
        if (pendingOpen) {
          const openPromise = pendingOpen;
          pendingOpen = null;
          try {
            const openedHandle = await openPromise;
            if (!fileHandle) {
              fileHandle = openedHandle;
            }
          } catch {
            // Open failed; nothing to close
          }
        }
        if (pendingWrite) {
          const writePromise = pendingWrite;
          pendingWrite = null;
          await writePromise.catch(() => undefined);
        }
        if (fileHandle) {
          const fh = fileHandle;
          fileHandle = null;
          await fh.close().catch(() => undefined);
        }
        await this.safeUnlinkStagedFile(tempFilePath, options?.storageConfig);
      })();
      return cleanupPromise;
    };

    const writeFileBytes = async (chunk: Buffer): Promise<void> => {
      if (chunk.length === 0) return;

      if (cleanupStarted || requestAborted) {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Backup upload connection was interrupted before completion.',
          400
        );
      }

      if (fileSizeBytes + chunk.length > maxFileBytes) {
        throw new BackupUploadError(
          'UPLOAD_TOO_LARGE',
          `Backup upload exceeds the maximum permitted size of ${Math.round(maxFileBytes / (1024 * 1024))} MB.`,
          413
        );
      }

      if (!magicValidated) {
        const needed = BACKUP_ARCHIVE_MAGIC.length - magicProbe.length;
        const take = chunk.subarray(0, Math.min(needed, chunk.length));
        magicProbe = Buffer.concat([magicProbe, take]);
        if (magicProbe.length >= BACKUP_ARCHIVE_MAGIC.length) {
          if (!magicProbe.subarray(0, BACKUP_ARCHIVE_MAGIC.length).equals(BACKUP_ARCHIVE_MAGIC)) {
            throw new BackupUploadError(
              'INVALID_BACKUP_SIGNATURE',
              'Uploaded file is not a valid encrypted CoreERP backup archive (invalid header signature).',
              400
            );
          }
          magicValidated = true;
        }
      }

      if (!fileHandle) {
        const openTask = fs.promises.open(tempFilePath, 'wx', 0o600);
        pendingOpen = openTask;
        try {
          fileHandle = await openTask;
        } finally {
          if (pendingOpen === openTask) {
            pendingOpen = null;
          }
        }
        if (cleanupStarted || requestAborted) {
          throw new BackupUploadError(
            'UPLOAD_ABORTED',
            'Backup upload connection was interrupted before completion.',
            400
          );
        }
      }

      const activeHandle = fileHandle;
      const writeTask = (async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await activeHandle.write(chunk, offset, chunk.length - offset);
          if (bytesWritten <= 0) {
            throw new BackupUploadError(
              'UPLOAD_IO_ERROR',
              'Failed writing uploaded backup bytes to temporary staging storage.',
              500
            );
          }
          offset += bytesWritten;
        }
      })();
      pendingWrite = writeTask;
      try {
        await writeTask;
      } finally {
        if (pendingWrite === writeTask) {
          pendingWrite = null;
        }
      }

      sha256Hasher.update(chunk);
      fileSizeBytes += chunk.length;
    };

    const finalizeCurrentPart = async (): Promise<void> => {
      if (currentIsFile) {
        if (fileSizeBytes === 0) {
          throw new BackupUploadError('EMPTY_UPLOAD', 'Uploaded backup archive file is empty.', 400);
        }
        if (!magicValidated) {
          throw new BackupUploadError(
            'INVALID_BACKUP_SIGNATURE',
            'Uploaded file is too short to be a valid CoreERP backup archive.',
            400
          );
        }
        if (fileHandle) {
          const fh = fileHandle;
          await fh.sync();
          fileHandle = null;
          await fh.close();
        }
      } else {
        fields[currentFieldName] = Buffer.concat(currentFieldChunks).toString('utf8');
        currentFieldChunks = [];
        currentFieldBytes = 0;
      }
    };

    const processBuffer = async (): Promise<void> => {
      while (state !== 'DONE') {
        if (state === 'PREAMBLE') {
          const idx = buffer.indexOf(firstBoundary);
          if (idx === -1) {
            // Keep tail in case boundary spans chunk edge
            if (buffer.length > firstBoundary.length * 2) {
              buffer = buffer.subarray(buffer.length - firstBoundary.length);
            }
            return;
          }
          buffer = buffer.subarray(idx + firstBoundary.length);
          state = 'AFTER_BOUNDARY';
          continue;
        }

        if (state === 'AFTER_BOUNDARY') {
          if (buffer.length < 2) return;
          const marker = buffer.subarray(0, 2).toString('ascii');
          if (marker === '--') {
            state = 'DONE';
            buffer = Buffer.alloc(0);
            return;
          }
          if (marker === '\r\n') {
            buffer = buffer.subarray(2);
            state = 'HEADERS';
            continue;
          }
          throw new BackupUploadError(
            'MALFORMED_MULTIPART',
            'Malformed multipart boundary terminator.',
            400
          );
        }

        if (state === 'HEADERS') {
          const headerEnd = buffer.indexOf(HEADER_SEPARATOR);
          if (headerEnd === -1) {
            if (buffer.length > MAX_PART_HEADER_BYTES) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Multipart section headers exceed maximum permitted size.',
                400
              );
            }
            return;
          }
          const headerBlock = buffer.subarray(0, headerEnd).toString('utf8');
          buffer = buffer.subarray(headerEnd + HEADER_SEPARATOR.length);

          const { fieldName, fileName } = parsePartDisposition(headerBlock);
          currentFieldName = fieldName;

          if (fileName !== null) {
            if (sawFile) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Only a single backup archive file may be uploaded per request.',
                400
              );
            }
            if (
              options?.expectedFileFieldName &&
              fieldName !== options.expectedFileFieldName
            ) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                `Unexpected file upload field "${fieldName}". Expected "${options.expectedFileFieldName}".`,
                400
              );
            }
            originalFileName = validateSafeUploadFileName(fileName);
            sawFile = true;
            currentIsFile = true;
          } else {
            fieldCount += 1;
            if (fieldCount > MAX_TEXT_FIELDS) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Too many form fields in backup upload request.',
                400
              );
            }
            currentIsFile = false;
            currentFieldChunks = [];
            currentFieldBytes = 0;
          }
          state = 'BODY';
          continue;
        }

        if (state === 'BODY') {
          const delimIdx = buffer.indexOf(delimiter);
          if (delimIdx !== -1) {
            const payloadSlice = buffer.subarray(0, delimIdx);
            if (currentIsFile) {
              await writeFileBytes(payloadSlice);
            } else {
              currentFieldBytes += payloadSlice.length;
              if (currentFieldBytes > MAX_TEXT_FIELD_BYTES) {
                throw new BackupUploadError(
                  'MALFORMED_MULTIPART',
                  `Form field "${currentFieldName}" exceeds maximum permitted length.`,
                  400
                );
              }
              currentFieldChunks.push(Buffer.from(payloadSlice));
            }
            await finalizeCurrentPart();
            buffer = buffer.subarray(delimIdx + delimiter.length);
            state = 'AFTER_BOUNDARY';
            continue;
          }

          // Flush safe prefix while keeping rolling overlap buffer (`delimiter.length - 1`)
          const keepBytes = delimiter.length - 1;
          if (buffer.length > keepBytes) {
            const flushEnd = buffer.length - keepBytes;
            const safeSlice = buffer.subarray(0, flushEnd);
            if (currentIsFile) {
              await writeFileBytes(safeSlice);
            } else {
              currentFieldBytes += safeSlice.length;
              if (currentFieldBytes > MAX_TEXT_FIELD_BYTES) {
                throw new BackupUploadError(
                  'MALFORMED_MULTIPART',
                  `Form field "${currentFieldName}" exceeds maximum permitted length.`,
                  400
                );
              }
              currentFieldChunks.push(Buffer.from(safeSlice));
            }
            buffer = buffer.subarray(flushEnd);
          }
          return;
        }
      }
    };

    try {
      for await (const rawChunk of req) {
        if (requestAborted) {
          throw new BackupUploadError(
            'UPLOAD_ABORTED',
            'Backup upload connection was interrupted before completion.',
            400
          );
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        await processBuffer();
        if ((state as ParserState) === 'DONE') {
          break;
        }
      }

      if (requestAborted || (state as ParserState) !== 'DONE') {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Upload stream ended before the backup archive transfer completed.',
          400
        );
      }

      if (!sawFile || !originalFileName) {
        throw new BackupUploadError(
          'MISSING_FILE',
          'Please attach a .coreerp-backup archive file to upload.',
          400
        );
      }

      // Sanity check file exists as a regular non-symlink file
      const st = await fs.promises.lstat(tempFilePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new BackupUploadError(
          'SYMLINK_REJECTED',
          'Staged backup upload file is not a regular file.',
          500
        );
      }

      return {
        tempFilePath,
        originalFileName,
        sizeBytes: fileSizeBytes,
        sha256: sha256Hasher.digest('hex'),
        fields,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      // Ensure unread request body doesn't leave socket hanging
      if (!req.readableEnded && !req.destroyed) {
        req.resume();
      }
      if (err instanceof BackupUploadError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Backup upload connection was interrupted before completion.',
          400
        );
      }
      throw new BackupUploadError(
        'UPLOAD_IO_ERROR',
        'Failed to process streaming backup upload.',
        500
      );
    } finally {
      req.removeListener('aborted', onRequestAborted);
    }
  }
}
