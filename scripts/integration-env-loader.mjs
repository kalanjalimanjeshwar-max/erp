import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INTEGRATION_ENV_FILENAME = '.env.integration-test';

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strips matching surrounding single or double quotes and outer whitespace.
 * For unquoted values, strips inline `#` comments preceded by whitespace.
 */
export function parseEnvValue(rawValue) {
  if (typeof rawValue !== 'string') {
    return '';
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.startsWith('"')) {
    const closingIdx = trimmed.indexOf('"', 1);
    if (closingIdx !== -1 && trimmed.slice(closingIdx + 1).trim().replace(/^#.*$/, '') === '') {
      return trimmed.slice(1, closingIdx).trim();
    }
  }
  if (trimmed.startsWith("'")) {
    const closingIdx = trimmed.indexOf("'", 1);
    if (closingIdx !== -1 && trimmed.slice(closingIdx + 1).trim().replace(/^#.*$/, '') === '') {
      return trimmed.slice(1, closingIdx).trim();
    }
  }
  // Unquoted value: strip trailing inline comment preceded by whitespace
  const inlineCommentMatch = trimmed.match(/^(.*?)\s+#.*$/);
  return (inlineCommentMatch ? inlineCommentMatch[1] : trimmed).trim();
}

/**
 * Parses `.env.integration-test` content safely.
 *
 * Security invariants:
 * - Never includes any case-insensitive `DATABASE_URL` key (prevents split-brain DB routing).
 * - Never prints, logs, or exposes parsed values.
 */
export function parseIntegrationEnvContent(content) {
  const entries = {};
  const blockedKeys = [];

  if (typeof content !== 'string' || !content) {
    return { entries, blockedKeys };
  }

  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('export ') || line.startsWith('export\t')) {
      line = line.slice(6).trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }

    const key = line.slice(0, eqIdx).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      continue;
    }

    // Never import DATABASE_URL from .env.integration-test
    if (key.toUpperCase() === 'DATABASE_URL') {
      blockedKeys.push(key);
      continue;
    }

    entries[key] = parseEnvValue(line.slice(eqIdx + 1));
  }

  return { entries, blockedKeys };
}

/**
 * Reads ONLY `<projectRoot>/.env.integration-test`.
 * NEVER reads `.env`, `.env.local`, `.env.production`, or `prisma/.env`.
 */
export function readIntegrationEnvFile(projectRoot = DEFAULT_PROJECT_ROOT) {
  const filePath = path.resolve(projectRoot, INTEGRATION_ENV_FILENAME);
  if (!fs.existsSync(filePath)) {
    return {
      exists: false,
      filePath,
      entries: {},
      blockedKeys: [],
    };
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const { entries, blockedKeys } = parseIntegrationEnvContent(content);
  return {
    exists: true,
    filePath,
    entries,
    blockedKeys,
  };
}

/**
 * Checks whether an environment object already has an explicitly supplied key
 * (case-insensitive to match Windows PowerShell / cmd.exe env semantics).
 */
export function findExistingEnvKey(env, targetKey) {
  if (!env || typeof env !== 'object') {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, targetKey) && env[targetKey] !== undefined) {
    return targetKey;
  }
  const upperTarget = targetKey.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upperTarget && env[key] !== undefined) {
      return key;
    }
  }
  return undefined;
}

/**
 * Loads `<projectRoot>/.env.integration-test` into `targetEnv` for integration-test execution:
 * - Never overrides explicitly supplied environment variables in `targetEnv`.
 * - Never reads `.env` or `prisma/.env`, and never loads `DATABASE_URL`.
 * - Sets `NODE_ENV='test'` if not already set.
 * - Sets `COREERP_INTEGRATION_TEST_MODE='true'` when `enableIntegrationMode` is true and
 *   no explicit non-empty `COREERP_INTEGRATION_TEST_MODE` was already supplied by the caller.
 * - Never prints, logs, or exposes credentials or secret values.
 */
export function loadIntegrationTestEnv(targetEnv = process.env, options = {}) {
  const {
    projectRoot = DEFAULT_PROJECT_ROOT,
    enableIntegrationMode = true,
  } = options;

  const callerModeKey = findExistingEnvKey(targetEnv, 'COREERP_INTEGRATION_TEST_MODE');
  const callerExplicitMode =
    callerModeKey !== undefined ? String(targetEnv[callerModeKey] ?? '').trim() : '';

  const fileResult = readIntegrationEnvFile(projectRoot);
  const loadedKeys = [];
  const skippedExplicitKeys = [];

  for (const [key, value] of Object.entries(fileResult.entries)) {
    const existingKey = findExistingEnvKey(targetEnv, key);
    if (existingKey !== undefined) {
      skippedExplicitKeys.push(key);
      continue;
    }
    targetEnv[key] = value;
    loadedKeys.push(key);
  }

  if (!findExistingEnvKey(targetEnv, 'NODE_ENV')) {
    targetEnv.NODE_ENV = 'test';
  }

  if (enableIntegrationMode && !callerExplicitMode) {
    targetEnv.COREERP_INTEGRATION_TEST_MODE = 'true';
  }

  return {
    envFileExists: fileResult.exists,
    envFilePath: fileResult.filePath,
    loadedKeys,
    skippedExplicitKeys,
    blockedKeys: fileResult.blockedKeys,
  };
}
