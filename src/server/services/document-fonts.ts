/**
 * Centralized Cross-Platform Unicode Font Loader for CoreERP Document Exports (PDFKit).
 *
 * Resolves legally distributable, project-managed font assets from npm dependencies
 * (`dejavu-fonts-ttf` for full Unicode Latin/Serif/Mono including ₹ U+20B9, € U+20AC,
 * £ U+00A3, ¥ U+00A5, and `@fontsource/noto-sans-kannada` for Kannada script).
 *
 * Never relies on OS-specific Linux system paths (`/usr/share/fonts/...`) and never
 * silently falls back to WinAnsi PDF Standard 14 fonts (Helvetica/Times/Courier).
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveAppRoot } from '../config/runtime-paths.js';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const moduleRequire = createRequire(import.meta.url);

export const REQUIRED_CURRENCY_CODE_POINTS = Object.freeze([
  0x0024, // $ (USD, CAD, AUD, SGD)
  0x00a3, // £ (GBP)
  0x00a5, // ¥ (JPY)
  0x20ac, // € (EUR)
  0x20b9, // ₹ (INR)
]);

export interface DocumentFontSources {
  latinRegular: string;
  latinBold: string;
  serifRegular: string;
  serifBold: string;
  monoRegular: string;
  monoBold: string;
  kannadaRegular: string | null;
  kannadaBold: string | null;
}

export interface DocumentFontAssets {
  latinRegular: Buffer;
  latinBold: Buffer;
  serifRegular: Buffer;
  serifBold: Buffer;
  monoRegular: Buffer;
  monoBold: Buffer;
  kannadaRegular: Buffer | null;
  kannadaBold: Buffer | null;
  sources: DocumentFontSources;
}

export interface DocumentFontLoaderOptions {
  /** Override package resolution for deterministic unit testing. */
  resolvePackageAsset?: (specifier: string) => string | null;
  /** Override file reading for deterministic unit testing. */
  readFile?: (filePath: string) => Buffer | null;
  /** Bypass module cache when true (useful for isolated tests). */
  bypassCache?: boolean;
}

export class DocumentFontError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DocumentFontError';
    this.code = code;
    this.statusCode = 500;
  }
}

/**
 * Validates that a buffer begins with a recognized SFNT/TrueType/OpenType signature.
 */
export function isValidSfntBuffer(buf: Buffer | null | undefined): buf is Buffer {
  if (!buf || buf.length < 12) return false;
  const tag = buf.readUInt32BE(0);
  // 0x00010000 (TrueType), 'OTTO' (CFF OpenType), 'true' (Apple TTF), 'typ1', 'ttcf'
  return (
    tag === 0x00010000 ||
    tag === 0x4f54544f ||
    tag === 0x74727565 ||
    tag === 0x74797031 ||
    tag === 0x74746366
  );
}

/**
 * Converts a WOFF1 font buffer (used by @fontsource/noto-sans-kannada) into a standard SFNT/TTF buffer
 * that PDFKit / fontkit can embed directly into PDF streams.
 */
export function woffToTtf(woff: Buffer): Buffer {
  if (!woff || woff.length < 44) {
    throw new Error('Invalid WOFF font buffer: truncated header.');
  }
  const signature = woff.toString('ascii', 0, 4);
  if (signature !== 'wOFF') {
    throw new Error('Invalid WOFF font header.');
  }
  const flavor = woff.readUInt32BE(4);
  const numTables = woff.readUInt16BE(12);

  let searchRange = 16;
  let entrySelector = 0;
  while (searchRange * 2 <= numTables) {
    searchRange *= 2;
    entrySelector += 1;
  }
  const rangeShift = numTables * 16 - searchRange;

  const tables: Array<{
    tag: string;
    checksum: number;
    data: Buffer;
    origLength: number;
  }> = [];

  for (let i = 0; i < numTables; i++) {
    const entryOffset = 44 + i * 20;
    const tag = woff.toString('ascii', entryOffset, entryOffset + 4);
    const offset = woff.readUInt32BE(entryOffset + 4);
    const compLength = woff.readUInt32BE(entryOffset + 8);
    const origLength = woff.readUInt32BE(entryOffset + 12);
    const checksum = woff.readUInt32BE(entryOffset + 16);

    const compressed = woff.subarray(offset, offset + compLength);
    const data = compLength < origLength ? zlib.inflateSync(compressed) : Buffer.from(compressed);
    tables.push({ tag, checksum, data, origLength });
  }

  let currentOffset = 12 + numTables * 16;
  const header = Buffer.alloc(12 + numTables * 16);
  header.writeUInt32BE(flavor, 0);
  header.writeUInt16BE(numTables, 4);
  header.writeUInt16BE(searchRange, 6);
  header.writeUInt16BE(entrySelector, 8);
  header.writeUInt16BE(rangeShift, 10);

  const chunks: Buffer[] = [header];
  tables.forEach((t, idx) => {
    const recOffset = 12 + idx * 16;
    header.write(t.tag, recOffset, 4, 'ascii');
    header.writeUInt32BE(t.checksum, recOffset + 4);
    header.writeUInt32BE(currentOffset, recOffset + 8);
    header.writeUInt32BE(t.origLength, recOffset + 12);

    const paddedLen = (t.data.length + 3) & ~3;
    if (paddedLen > t.data.length) {
      const padded = Buffer.alloc(paddedLen);
      t.data.copy(padded);
      chunks.push(padded);
    } else {
      chunks.push(t.data);
    }
    currentOffset += paddedLen;
  });

  return Buffer.concat(chunks);
}

/**
 * Resolves a project-managed npm font asset path cross-platform (Windows, Linux, macOS)
 * using Node module resolution with workspace `node_modules` fallback.
 */
function defaultResolvePackageAsset(specifier: string): string | null {
  try {
    return moduleRequire.resolve(specifier);
  } catch {
    // Fallback to workspace node_modules relative to APP_ROOT for bundled/tsx/service runtimes
    const segments = specifier.split('/');
    const candidate = path.resolve(resolveAppRoot(), 'node_modules', ...segments);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    return null;
  }
}

function defaultReadFile(filePath: string): Buffer | null {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath);
    }
  } catch {
    // Handled by caller
  }
  return null;
}

let cachedFontAssets: DocumentFontAssets | null = null;

export function resetDocumentFontAssetsCache(): void {
  cachedFontAssets = null;
}

/**
 * Loads all embedded Unicode font buffers required for PDF document generation.
 *
 * Throws `DocumentFontError` if the required Unicode Latin font (`dejavu-fonts-ttf/ttf/DejaVuSans.ttf`)
 * is missing or corrupt — never silently falling back to non-Unicode PDFKit Helvetica.
 */
export function loadDocumentFontAssets(options?: DocumentFontLoaderOptions): DocumentFontAssets {
  const useCache =
    !options?.bypassCache && !options?.resolvePackageAsset && !options?.readFile;
  if (useCache && cachedFontAssets) {
    return cachedFontAssets;
  }

  const resolveAsset = options?.resolvePackageAsset ?? defaultResolvePackageAsset;
  const readFile = options?.readFile ?? defaultReadFile;

  const loadTtfAsset = (specifier: string): { buffer: Buffer; source: string } | null => {
    const resolved = resolveAsset(specifier);
    if (!resolved) return null;
    const raw = readFile(resolved);
    if (!isValidSfntBuffer(raw)) return null;
    return { buffer: raw, source: resolved };
  };

  const loadWoffAsTtfAsset = (specifier: string): { buffer: Buffer; source: string } | null => {
    const resolved = resolveAsset(specifier);
    if (!resolved) return null;
    const raw = readFile(resolved);
    if (!raw) return null;
    try {
      const converted = woffToTtf(raw);
      if (!isValidSfntBuffer(converted)) return null;
      return { buffer: converted, source: resolved };
    } catch {
      return null;
    }
  };

  const latinRegularAsset = loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
  if (!latinRegularAsset) {
    throw new DocumentFontError(
      'UNICODE_LATIN_FONT_MISSING',
      'Required Unicode PDF font asset "dejavu-fonts-ttf/ttf/DejaVuSans.ttf" is missing or invalid. ' +
        'Run "npm install" to restore project-managed Unicode font dependencies; PDF export refuses to fall back to non-Unicode Helvetica.'
    );
  }

  const latinBoldAsset =
    loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf') ?? latinRegularAsset;

  const serifRegularAsset =
    loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSerif.ttf') ?? latinRegularAsset;
  const serifBoldAsset =
    loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSerif-Bold.ttf') ??
    (serifRegularAsset !== latinRegularAsset ? serifRegularAsset : latinBoldAsset);

  const monoRegularAsset =
    loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf') ?? latinRegularAsset;
  const monoBoldAsset =
    loadTtfAsset('dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf') ??
    (monoRegularAsset !== latinRegularAsset ? monoRegularAsset : latinBoldAsset);

  const kannadaRegularAsset = loadWoffAsTtfAsset(
    '@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-400-normal.woff'
  );
  const kannadaBoldAsset =
    loadWoffAsTtfAsset(
      '@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-700-normal.woff'
    ) ?? kannadaRegularAsset;

  const assets: DocumentFontAssets = {
    latinRegular: latinRegularAsset.buffer,
    latinBold: latinBoldAsset.buffer,
    serifRegular: serifRegularAsset.buffer,
    serifBold: serifBoldAsset.buffer,
    monoRegular: monoRegularAsset.buffer,
    monoBold: monoBoldAsset.buffer,
    kannadaRegular: kannadaRegularAsset ? kannadaRegularAsset.buffer : null,
    kannadaBold: kannadaBoldAsset ? kannadaBoldAsset.buffer : null,
    sources: {
      latinRegular: latinRegularAsset.source,
      latinBold: latinBoldAsset.source,
      serifRegular: serifRegularAsset.source,
      serifBold: serifBoldAsset.source,
      monoRegular: monoRegularAsset.source,
      monoBold: monoBoldAsset.source,
      kannadaRegular: kannadaRegularAsset ? kannadaRegularAsset.source : null,
      kannadaBold: kannadaBoldAsset ? kannadaBoldAsset.source : null,
    },
  };

  if (useCache) {
    cachedFontAssets = assets;
  }

  return assets;
}

/**
 * Ensures the embedded Kannada Unicode font is loaded before rendering Kannada script
 * (`U+0C80–U+0CFF`) into PDF output.
 */
export function assertKannadaFontAvailable(fonts: DocumentFontAssets): void {
  if (!fonts.kannadaRegular) {
    throw new DocumentFontError(
      'UNICODE_KANNADA_FONT_MISSING',
      'Required Kannada Unicode PDF font asset "@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-400-normal.woff" ' +
        'is missing or invalid. Run "npm install" to restore Kannada font support.'
    );
  }
}
