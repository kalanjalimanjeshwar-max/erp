#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROJECT_ROOT,
  findExistingEnvKey,
  loadIntegrationTestEnv,
  readIntegrationEnvFile,
} from './integration-env-loader.mjs';

export const APPROVED_INTEGRATION_HOSTS = new Set(['localhost', '127.0.0.1']);
export const INTEGRATION_DB_PORT = '5434';
export const INTEGRATION_DB_NAME = 'core_erp_integration_test';

/**
 * Trims whitespace and strips matching surrounding single or double quotes.
 */
export function normalizeDatabaseUrl(rawValue) {
  if (typeof rawValue !== 'string') {
    return '';
  }
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Redacts credentials from a database URL so secrets never appear in diagnostics.
 */
export function redactDatabaseUrl(rawValue) {
  const normalized = normalizeDatabaseUrl(rawValue);
  if (!normalized) {
    return '[NOT_CONFIGURED]';
  }
  try {
    const parsed = new URL(normalized);
    const auth = parsed.username ? `${parsed.username}:*****@` : '';
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}`;
  } catch {
    return '[REDACTED_INVALID_URL]';
  }
}

/**
 * Strictly validates TEST_DATABASE_URL for the dedicated PostgreSQL 16 integration database.
 * Never includes credentials or raw connection strings in thrown errors.
 */
export function validateIntegrationTestDatabaseUrl(rawValue) {
  const normalizedUrl = normalizeDatabaseUrl(rawValue);
  if (!normalizedUrl) {
    throw new Error(
      '[INTEGRATION RUNNER SAFETY VIOLATION] TEST_DATABASE_URL is required to run CoreERP integration tests. ' +
        `Expected a local PostgreSQL URL targeting localhost or 127.0.0.1 on port ${INTEGRATION_DB_PORT} for database "${INTEGRATION_DB_NAME}".`
    );
  }

  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch {
    throw new Error(
      '[INTEGRATION RUNNER SAFETY VIOLATION] Invalid or unparseable TEST_DATABASE_URL. ' +
        `Expected a valid PostgreSQL URL targeting localhost or 127.0.0.1:${INTEGRATION_DB_PORT}/${INTEGRATION_DB_NAME}.`
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(
      `[INTEGRATION RUNNER SAFETY VIOLATION] Forbidden protocol "${parsed.protocol}" in TEST_DATABASE_URL (${redactDatabaseUrl(normalizedUrl)}). Only PostgreSQL is allowed.`
    );
  }

  if (!APPROVED_INTEGRATION_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `[INTEGRATION RUNNER SAFETY VIOLATION] Unapproved host "${parsed.hostname}" in TEST_DATABASE_URL (${redactDatabaseUrl(normalizedUrl)}). Only localhost or 127.0.0.1 is allowed.`
    );
  }

  if (parsed.port !== INTEGRATION_DB_PORT) {
    throw new Error(
      `[INTEGRATION RUNNER SAFETY VIOLATION] Unapproved port "${parsed.port || 'default'}" in TEST_DATABASE_URL (${redactDatabaseUrl(normalizedUrl)}). Dedicated integration tests must run strictly on port ${INTEGRATION_DB_PORT}.`
    );
  }

  const dbName = parsed.pathname.replace(/^\//, '').split('?')[0];
  if (dbName !== INTEGRATION_DB_NAME) {
    throw new Error(
      `[INTEGRATION RUNNER SAFETY VIOLATION] Unapproved database "${dbName || '(empty)'}" in TEST_DATABASE_URL (${redactDatabaseUrl(normalizedUrl)}). Expected strictly "${INTEGRATION_DB_NAME}".`
    );
  }

  return {
    normalizedUrl,
    sanitizedUrl: redactDatabaseUrl(normalizedUrl),
  };
}

/**
 * Reads ONLY `TEST_DATABASE_URL` from `<projectRoot>/.env.integration-test` when the
 * caller did not define `TEST_DATABASE_URL` in the shell environment.
 * NEVER reads `.env`, `prisma/.env`, or `DATABASE_URL`.
 */
export function readIntegrationUrlFromDedicatedEnvFile(projectRoot = DEFAULT_PROJECT_ROOT) {
  try {
    const { exists, entries } = readIntegrationEnvFile(projectRoot);
    if (!exists || typeof entries.TEST_DATABASE_URL !== 'string' || !entries.TEST_DATABASE_URL) {
      return undefined;
    }
    return normalizeDatabaseUrl(entries.TEST_DATABASE_URL);
  } catch {
    return undefined;
  }
}

/**
 * Prepares an isolated child environment for integration tests:
 * - Loads `<projectRoot>/.env.integration-test` (when `options.projectRoot` is provided)
 *   without overriding explicitly supplied `baseEnv` variables and without ever reading
 *   `.env`, `prisma/.env`, or `DATABASE_URL`
 * - Validates TEST_DATABASE_URL upfront (strictly localhost/127.0.0.1, port 5434, core_erp_integration_test)
 * - Sets NODE_ENV=test and COREERP_INTEGRATION_TEST_MODE=true
 * - Removes DATABASE_URL completely to prevent split-brain routing
 */
export function buildIntegrationChildEnv(baseEnv = process.env, options = {}) {
  const childEnv = { ...baseEnv };

  if (options.projectRoot) {
    loadIntegrationTestEnv(childEnv, {
      projectRoot: options.projectRoot,
      enableIntegrationMode: false,
    });
  }

  const testUrlKey = findExistingEnvKey(childEnv, 'TEST_DATABASE_URL');
  const rawTestUrl = testUrlKey !== undefined ? childEnv[testUrlKey] : undefined;
  const { normalizedUrl, sanitizedUrl } = validateIntegrationTestDatabaseUrl(rawTestUrl);

  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (upper === 'DATABASE_URL' || (upper === 'TEST_DATABASE_URL' && key !== 'TEST_DATABASE_URL')) {
      delete childEnv[key];
    }
  }
  childEnv.NODE_ENV = 'test';
  childEnv.COREERP_INTEGRATION_TEST_MODE = 'true';
  childEnv.TEST_DATABASE_URL = normalizedUrl;

  return {
    childEnv,
    sanitizedUrl,
  };
}

export { DEFAULT_PROJECT_ROOT };

/**
 * Normalizes line endings and horizontal whitespace so canonical `prisma/schema.prisma`
 * can be accurately compared against Prisma's formatted `node_modules/.prisma/client/schema.prisma`.
 */
export function normalizePrismaSchemaForComparison(schemaText) {
  return String(schemaText)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim().replace(/[ \t]+/g, ' '))
    .filter(Boolean)
    .join('\n');
}

/**
 * Returns true only when the generated Prisma Client artifacts exist AND their
 * embedded `schema.prisma` matches the canonical `prisma/schema.prisma`.
 */
export function isGeneratedPrismaClientSynced(projectRoot = DEFAULT_PROJECT_ROOT) {
  const canonicalSchemaPath = path.resolve(projectRoot, 'prisma', 'schema.prisma');
  const generatedClientDir = path.resolve(projectRoot, 'node_modules', '.prisma', 'client');
  const generatedSchemaPath = path.join(generatedClientDir, 'schema.prisma');
  const generatedIndexPath = path.join(generatedClientDir, 'index.js');
  const generatedTypesPath = path.join(generatedClientDir, 'index.d.ts');

  if (
    !fs.existsSync(canonicalSchemaPath) ||
    !fs.existsSync(generatedSchemaPath) ||
    !fs.existsSync(generatedIndexPath) ||
    !fs.existsSync(generatedTypesPath)
  ) {
    return false;
  }

  try {
    const canonical = fs.readFileSync(canonicalSchemaPath, 'utf-8');
    const generated = fs.readFileSync(generatedSchemaPath, 'utf-8');
    return (
      normalizePrismaSchemaForComparison(canonical) ===
      normalizePrismaSchemaForComparison(generated)
    );
  } catch {
    return false;
  }
}

/**
 * Resolves the locally installed Prisma CLI JS entrypoint without npx or shell lookup.
 */
export function resolvePrismaCliPath() {
  const require = createRequire(import.meta.url);
  const prismaPkgPath = require.resolve('prisma/package.json');
  const prismaDir = path.dirname(prismaPkgPath);
  const pkg = JSON.parse(fs.readFileSync(prismaPkgPath, 'utf-8'));

  let relBin = 'build/index.js';
  if (typeof pkg.bin === 'string') {
    relBin = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin.prisma === 'string') {
    relBin = pkg.bin.prisma;
  }

  const cliPath = path.resolve(prismaDir, relBin);
  if (!fs.existsSync(cliPath)) {
    throw new Error(
      `[PRISMA CLIENT SYNC ERROR] Resolved Prisma CLI entrypoint does not exist at "${cliPath}".`
    );
  }
  return cliPath;
}

/**
 * Resolves the locally installed tsx CLI JS entrypoint without npx or shell lookup.
 */
export function resolveTsxCliPath() {
  const require = createRequire(import.meta.url);
  const tsxPkgPath = require.resolve('tsx/package.json');
  const tsxDir = path.dirname(tsxPkgPath);
  const pkg = JSON.parse(fs.readFileSync(tsxPkgPath, 'utf-8'));

  let relBin = 'dist/cli.mjs';
  if (typeof pkg.bin === 'string') {
    relBin = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin.tsx === 'string') {
    relBin = pkg.bin.tsx;
  }

  const cliPath = path.resolve(tsxDir, relBin);
  if (!fs.existsSync(cliPath)) {
    throw new Error(
      `[INTEGRATION MIGRATION ERROR] Resolved tsx CLI entrypoint does not exist at "${cliPath}".`
    );
  }
  return cliPath;
}

/**
 * Applies and verifies all pending repository Prisma migrations strictly against the
 * validated isolated integration database (`localhost`/`127.0.0.1`, port `5434`,
 * database `core_erp_integration_test`) by delegating to the canonical isolated migrator
 * (`scripts/migrate-target-db.ts --target integration --execute`).
 *
 * Safety invariants:
 * - Validates TEST_DATABASE_URL and strips all DATABASE_URL variants BEFORE spawning.
 * - Never invokes npx, shell: true, db push, migrate reset, or production targets.
 * - Fails closed on unreachable PostgreSQL, migration failure, or migration drift.
 */
export function ensureIntegrationMigrationsApplied(options = {}) {
  const {
    projectRoot = DEFAULT_PROJECT_ROOT,
    env = process.env,
    spawnFn = spawnSync,
    execPath = process.execPath,
    tsxCliPath,
    migrateScriptPath,
    stderr = process.stderr,
  } = options;

  let childEnv;
  try {
    ({ childEnv } = buildIntegrationChildEnv(env, { projectRoot }));
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return { status: 1 };
  }

  const resolvedMigrateScript =
    migrateScriptPath ?? path.resolve(DEFAULT_PROJECT_ROOT, 'scripts', 'migrate-target-db.ts');
  if (!fs.existsSync(resolvedMigrateScript)) {
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Canonical isolated migration runner not found at "${resolvedMigrateScript}".\n`
    );
    return { status: 1 };
  }

  let resolvedTsxCli;
  try {
    resolvedTsxCli = tsxCliPath ?? resolveTsxCliPath();
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return { status: 1 };
  }

  const migrateResult = spawnFn(
    execPath,
    [resolvedTsxCli, resolvedMigrateScript, '--target', 'integration', '--execute'],
    {
      stdio: 'inherit',
      env: childEnv,
      cwd: projectRoot,
    }
  );

  if (migrateResult.error) {
    const code = migrateResult.error.code ? ` (${migrateResult.error.code})` : '';
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Failed to run isolated integration migrations via "${execPath}"${code}: ${migrateResult.error.message}\n`
    );
    return { status: 1 };
  }

  if (migrateResult.signal) {
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Isolated integration migration process terminated by signal ${migrateResult.signal}.\n`
    );
    return { status: 1 };
  }

  if (typeof migrateResult.status !== 'number' || migrateResult.status !== 0) {
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Integration database migration readiness failed with exit code ${migrateResult.status ?? 'unknown'}. Refusing to run integration tests.\n`
    );
    return {
      status:
        typeof migrateResult.status === 'number' && migrateResult.status !== 0
          ? migrateResult.status
          : 1,
    };
  }

  return { status: 0 };
}

/**
 * Ensures the generated Prisma Client in `node_modules/.prisma/client` matches
 * the canonical `prisma/schema.prisma`. When stale or missing (or when `force` is true),
 * invokes the local Prisma CLI via `process.execPath` without `npx` or `shell: true`.
 */
export function ensurePrismaClientGenerated(options = {}) {
  const {
    projectRoot = DEFAULT_PROJECT_ROOT,
    env = process.env,
    spawnFn = spawnSync,
    execPath = process.execPath,
    prismaCliPath,
    stderr = process.stderr,
    force = false,
    runnerLabel = 'INTEGRATION RUNNER',
  } = options;

  if (!force && isGeneratedPrismaClientSynced(projectRoot)) {
    return { status: 0, regenerated: false };
  }

  const canonicalSchemaPath = path.resolve(projectRoot, 'prisma', 'schema.prisma');
  if (!fs.existsSync(canonicalSchemaPath)) {
    stderr.write(
      `[${runnerLabel} ERROR] Canonical Prisma schema not found at "${canonicalSchemaPath}".\n`
    );
    return { status: 1, regenerated: false };
  }

  let resolvedPrismaCli;
  try {
    resolvedPrismaCli = prismaCliPath ?? resolvePrismaCliPath();
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return { status: 1, regenerated: false };
  }

  const genResult = spawnFn(
    execPath,
    [resolvedPrismaCli, 'generate', '--schema', canonicalSchemaPath],
    {
      stdio: 'inherit',
      env,
      cwd: projectRoot,
    }
  );

  if (genResult.error) {
    const code = genResult.error.code ? ` (${genResult.error.code})` : '';
    stderr.write(
      `[${runnerLabel} ERROR] Failed to regenerate Prisma Client via "${execPath}"${code}: ${genResult.error.message}\n`
    );
    return { status: 1, regenerated: false };
  }

  if (genResult.signal) {
    stderr.write(
      `[${runnerLabel} ERROR] Prisma Client generation terminated by signal ${genResult.signal}.\n`
    );
    return { status: 1, regenerated: false };
  }

  if (typeof genResult.status !== 'number' || genResult.status !== 0) {
    stderr.write(
      `[${runnerLabel} ERROR] Prisma Client generation failed with exit code ${genResult.status ?? 'unknown'}.\n`
    );
    return {
      status: typeof genResult.status === 'number' && genResult.status !== 0 ? genResult.status : 1,
      regenerated: false,
    };
  }

  return { status: 0, regenerated: true };
}

/**
 * Resolves the locally installed Vitest CLI entrypoint JS file without npx or shell lookup.
 */
export function resolveVitestCliPath() {
  const require = createRequire(import.meta.url);
  const vitestPkgPath = require.resolve('vitest/package.json');
  const vitestDir = path.dirname(vitestPkgPath);
  const pkg = JSON.parse(fs.readFileSync(vitestPkgPath, 'utf-8'));

  let relBin = 'vitest.mjs';
  if (typeof pkg.bin === 'string') {
    relBin = pkg.bin;
  } else if (pkg.bin && typeof pkg.bin.vitest === 'string') {
    relBin = pkg.bin.vitest;
  }

  const cliPath = path.resolve(vitestDir, relBin);
  if (!fs.existsSync(cliPath)) {
    throw new Error(
      `[INTEGRATION RUNNER ERROR] Resolved Vitest CLI entrypoint does not exist at "${cliPath}".`
    );
  }
  return cliPath;
}

const VALUE_TAKING_VITEST_FLAGS = new Set([
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--mode',
  '--reporter',
  '--outputFile',
  '--testNamePattern',
  '-t',
  '--pool',
  '--maxWorkers',
  '--minWorkers',
  '--testTimeout',
  '--hookTimeout',
  '--teardownTimeout',
  '--bail',
  '--retry',
  '--shard',
  '--project',
  '--environment',
  '--exclude',
]);

const isDefaultIntegrationDirArg = (value) =>
  typeof value === 'string' &&
  value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') === 'tests/integration';

/**
 * Resolves Vitest targets for integration tests cleanly:
 * - No positional test targets (e.g. `npm run test:integration` or flag-only args) -> defaults to `tests/integration`.
 * - One or more explicit positional targets -> forwards only the requested files/paths.
 * - Backward compatibility: if `tests/integration` precedes explicit sub-targets, strips only the redundant directory argument.
 */
export function resolveIntegrationVitestTargets(targetArgs = []) {
  const normalizedArgs = (Array.isArray(targetArgs) ? targetArgs : []).filter(
    (arg) => typeof arg === 'string' && arg.length > 0
  );
  const positionalIndices = [];
  for (let i = 0; i < normalizedArgs.length; i += 1) {
    const arg = normalizedArgs[i];
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_TAKING_VITEST_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    positionalIndices.push(i);
  }
  if (positionalIndices.length === 0) {
    return ['tests/integration', ...normalizedArgs];
  }
  const firstPositionalIndex = positionalIndices[0];
  if (isDefaultIntegrationDirArg(normalizedArgs[firstPositionalIndex]) && positionalIndices.length > 1) {
    return normalizedArgs.filter((_arg, idx) => idx !== firstPositionalIndex);
  }
  return [...normalizedArgs];
}

/**
 * Executes the complete integration test lifecycle directly via process.execPath:
 * 1. Validates TEST_DATABASE_URL strictly against localhost/127.0.0.1:5434/core_erp_integration_test
 *    and strips all DATABASE_URL variants.
 * 2. Applies and verifies all pending repository Prisma migrations via the canonical isolated
 *    migrator (`scripts/migrate-target-db.ts --target integration --execute`).
 * 3. Guarantees generated Prisma Client matches canonical `prisma/schema.prisma`.
 * 4. Runs Vitest against the target integration suite(s) with `--no-file-parallelism`.
 * Never uses npx.cmd, shell: true, or shell interpolation.
 */
export function runIntegrationTests(targetArgs = [], options = {}) {
  const {
    env = process.env,
    spawnFn = spawnSync,
    execPath = process.execPath,
    vitestCliPath,
    prismaCliPath,
    tsxCliPath,
    migrateScriptPath,
    projectRoot = DEFAULT_PROJECT_ROOT,
    forcePrismaGenerate = false,
    stderr = process.stderr,
  } = options;

  let childEnv;
  try {
    ({ childEnv } = buildIntegrationChildEnv(env, { projectRoot }));
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const migrationSync = ensureIntegrationMigrationsApplied({
    projectRoot,
    env: childEnv,
    spawnFn,
    execPath,
    tsxCliPath,
    migrateScriptPath,
    stderr,
  });
  if (migrationSync.status !== 0) {
    return migrationSync.status;
  }

  const prismaSync = ensurePrismaClientGenerated({
    projectRoot,
    env: childEnv,
    spawnFn,
    execPath,
    prismaCliPath,
    stderr,
    force: forcePrismaGenerate,
    runnerLabel: 'INTEGRATION RUNNER',
  });
  if (prismaSync.status !== 0) {
    return prismaSync.status;
  }

  let resolvedVitestCli;
  try {
    resolvedVitestCli = vitestCliPath ?? resolveVitestCliPath();
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const targets = resolveIntegrationVitestTargets(targetArgs);
  const args = [resolvedVitestCli, 'run', '--no-file-parallelism', ...targets];

  const result = spawnFn(execPath, args, {
    stdio: 'inherit',
    env: childEnv,
  });

  if (result.error) {
    const code = result.error.code ? ` (${result.error.code})` : '';
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Failed to spawn Vitest via "${execPath}"${code}: ${result.error.message}\n`
    );
    return 1;
  }

  if (result.signal) {
    stderr.write(
      `[INTEGRATION RUNNER ERROR] Vitest integration process terminated by signal ${result.signal}.\n`
    );
    return 1;
  }

  if (typeof result.status !== 'number') {
    stderr.write(
      '[INTEGRATION RUNNER ERROR] Vitest integration process exited without a numeric exit code.\n'
    );
    return 1;
  }

  return result.status;
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const exitCode = runIntegrationTests(process.argv.slice(2));
  process.exit(exitCode);
}
