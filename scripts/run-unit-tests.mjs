#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PROJECT_ROOT,
  ensurePrismaClientGenerated,
  resolveVitestCliPath,
} from './run-integration-tests.mjs';

/**
 * Prepares an isolated child environment for DB-free unit tests without mutating
 * the caller's shell environment:
 * - Removes ALL case-insensitive COREERP_INTEGRATION_TEST_MODE and TEST_DATABASE_URL
 *   variants so a prior integration-test shell session can never disable the unit-test
 *   Prisma execution barrier or route unit tests to the live PG16 integration database.
 * - Sets NODE_ENV=test.
 * - Leaves DATABASE_URL / UNIT_TEST_DATABASE_URL untouched so `tests/setup.ts` still
 *   strictly validates and fails closed on any unsafe database URL (e.g. port 5432/5434).
 */
export function buildUnitChildEnv(baseEnv = process.env) {
  const childEnv = { ...baseEnv };
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (upper === 'COREERP_INTEGRATION_TEST_MODE' || upper === 'TEST_DATABASE_URL') {
      delete childEnv[key];
    }
  }
  childEnv.NODE_ENV = 'test';
  return childEnv;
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

export function resolveUnitVitestTargets(targetArgs = []) {
  let hasPositionalTarget = false;
  for (let i = 0; i < targetArgs.length; i += 1) {
    const arg = targetArgs[i];
    if (arg === '--') {
      continue;
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_TAKING_VITEST_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    hasPositionalTarget = true;
    break;
  }
  return hasPositionalTarget ? [...targetArgs] : ['tests/unit', ...targetArgs];
}

/**
 * Executes Vitest unit tests directly via process.execPath against the local Vitest CLI.
 * Never uses npx.cmd, shell: true, or shell interpolation.
 */
export function runUnitTests(targetArgs = [], options = {}) {
  const {
    env = process.env,
    spawnFn = spawnSync,
    execPath = process.execPath,
    vitestCliPath,
    prismaCliPath,
    projectRoot = DEFAULT_PROJECT_ROOT,
    forcePrismaGenerate = false,
    stderr = process.stderr,
  } = options;

  const childEnv = buildUnitChildEnv(env);

  const prismaSync = ensurePrismaClientGenerated({
    projectRoot,
    env: childEnv,
    spawnFn,
    execPath,
    prismaCliPath,
    stderr,
    force: forcePrismaGenerate,
    runnerLabel: 'UNIT RUNNER',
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

  const targets = resolveUnitVitestTargets(targetArgs);
  const args = [resolvedVitestCli, 'run', ...targets];

  const result = spawnFn(execPath, args, {
    stdio: 'inherit',
    env: childEnv,
  });

  if (result.error) {
    const code = result.error.code ? ` (${result.error.code})` : '';
    stderr.write(
      `[UNIT RUNNER ERROR] Failed to spawn Vitest via "${execPath}"${code}: ${result.error.message}\n`
    );
    return 1;
  }

  if (result.signal) {
    stderr.write(
      `[UNIT RUNNER ERROR] Vitest unit process terminated by signal ${result.signal}.\n`
    );
    return 1;
  }

  if (typeof result.status !== 'number') {
    stderr.write(
      '[UNIT RUNNER ERROR] Vitest unit process exited without a numeric exit code.\n'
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
  const exitCode = runUnitTests(process.argv.slice(2));
  process.exit(exitCode);
}
