import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findExistingEnvKey,
  loadIntegrationTestEnv,
  parseEnvValue,
  parseIntegrationEnvContent,
  readIntegrationEnvFile,
} from '../../scripts/integration-env-loader.mjs';
import {
  buildIntegrationChildEnv,
  readIntegrationUrlFromDedicatedEnvFile,
  runIntegrationTests,
} from '../../scripts/run-integration-tests.mjs';
import { configureTestEnvironment } from '../setup.js';
import {
  assertIntegrationDbReady,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

describe('Integration-Test Environment Loading & Isolation Safety (DB-Free)', () => {
  const createdTempDirs: string[] = [];
  const validLocalhostUrl =
    'postgresql://erp_integration_user:SuperSecretIntegrationPass2026!@localhost:5434/core_erp_integration_test?schema=public';
  const validLoopbackUrl =
    'postgresql://erp_integration_user:ExplicitOverrideSecret999!@127.0.0.1:5434/core_erp_integration_test?schema=public';

  function makeTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-int-env-loader-'));
    createdTempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (createdTempDirs.length > 0) {
      const dir = createdTempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('1. Loading from .env.integration-test', () => {
    it('loads TEST_DATABASE_URL and non-conflicting variables from .env.integration-test and enables COREERP_INTEGRATION_TEST_MODE=true', () => {
      const tmpRoot = makeTempRoot();
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        [
          '# CoreERP isolated PG16 integration test environment',
          `export TEST_DATABASE_URL="${validLocalhostUrl}" # inline comment`,
          "INTEGRATION_CUSTOM_FLAG='enabled_flag'",
          'INTEGRATION_NUMERIC_LIMIT=42   # trailing comment',
          'COREERP_INTEGRATION_TEST_MODE=false',
        ].join('\r\n'),
        'utf-8'
      );

      const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = loadIntegrationTestEnv(env, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });

      expect(result.envFileExists).toBe(true);
      expect(env.TEST_DATABASE_URL).toBe(validLocalhostUrl);
      expect(env.INTEGRATION_CUSTOM_FLAG).toBe('enabled_flag');
      expect(env.INTEGRATION_NUMERIC_LIMIT).toBe('42');
      // Integration execution path enforces COREERP_INTEGRATION_TEST_MODE=true when caller did not explicitly set it
      expect(env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

      // Direct Vitest configureTestEnvironment accepts the loaded env in integration mode
      const configured = configureTestEnvironment(env, { config: vi.fn() }, tmpRoot);
      expect(configured.isIntegrationMode).toBe(true);
      expect(env.DATABASE_URL).toBeUndefined();
      expect(env.TEST_DATABASE_URL).toBe(validLocalhostUrl);

      // Must never print or log credentials
      expect(consoleLogSpy).not.toHaveBeenCalled();
      expect(consoleInfoSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it('never reads .env or prisma/.env and strictly strips DATABASE_URL entries from .env.integration-test', () => {
      const tmpRoot = makeTempRoot();
      fs.mkdirSync(path.join(tmpRoot, 'prisma'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, '.env'),
        `DATABASE_URL="postgresql://prod:ProdPass@localhost:5432/core_erp"\nTEST_DATABASE_URL="${validLocalhostUrl}"\n`,
        'utf-8'
      );
      fs.writeFileSync(
        path.join(tmpRoot, 'prisma', '.env'),
        `DATABASE_URL="postgresql://prod:ProdPass@localhost:5432/core_erp"\n`,
        'utf-8'
      );

      // Without .env.integration-test, nothing is loaded from .env or prisma/.env
      const envWithoutIntFile: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      const absentRes = loadIntegrationTestEnv(envWithoutIntFile, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });
      expect(absentRes.envFileExists).toBe(false);
      expect(envWithoutIntFile.TEST_DATABASE_URL).toBeUndefined();
      expect(envWithoutIntFile.DATABASE_URL).toBeUndefined();
      expect(readIntegrationUrlFromDedicatedEnvFile(tmpRoot)).toBeUndefined();

      // Even if .env.integration-test contains DATABASE_URL variants, they are blocked
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        [
          'DATABASE_URL="postgresql://erp_user:DevSecret@localhost:5432/core_erp"',
          'database_url="postgresql://erp_user:DevSecret@localhost:5432/core_erp"',
          `TEST_DATABASE_URL="${validLocalhostUrl}"`,
        ].join('\n'),
        'utf-8'
      );

      const envWithIntFile: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      const loaded = loadIntegrationTestEnv(envWithIntFile, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });
      expect(loaded.blockedKeys).toEqual(['DATABASE_URL', 'database_url']);
      expect(envWithIntFile.DATABASE_URL).toBeUndefined();
      expect(envWithIntFile.database_url).toBeUndefined();
      expect(envWithIntFile.TEST_DATABASE_URL).toBe(validLocalhostUrl);
    });
  });

  describe('2. Explicit Process Environment Variable Precedence', () => {
    it('does not override explicitly supplied process environment variables when loading .env.integration-test', () => {
      const tmpRoot = makeTempRoot();
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        [
          `TEST_DATABASE_URL="${validLocalhostUrl}"`,
          'INTEGRATION_CUSTOM_FLAG=from_file',
          'FILE_ONLY_OPTION=from_file_only',
        ].join('\n'),
        'utf-8'
      );

      const env: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        TEST_DATABASE_URL: validLoopbackUrl,
        INTEGRATION_CUSTOM_FLAG: 'from_shell_override',
      };

      const res = loadIntegrationTestEnv(env, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });

      expect(env.TEST_DATABASE_URL).toBe(validLoopbackUrl);
      expect(env.INTEGRATION_CUSTOM_FLAG).toBe('from_shell_override');
      expect(env.FILE_ONLY_OPTION).toBe('from_file_only');
      expect(env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(res.skippedExplicitKeys).toEqual(['TEST_DATABASE_URL', 'INTEGRATION_CUSTOM_FLAG']);
      expect(res.loadedKeys).toEqual(['FILE_ONLY_OPTION']);
    });

    it('preserves explicit caller COREERP_INTEGRATION_TEST_MODE override and case-insensitive explicit keys', () => {
      const tmpRoot = makeTempRoot();
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        `TEST_DATABASE_URL="${validLocalhostUrl}"\n`,
        'utf-8'
      );

      const env: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        COREERP_INTEGRATION_TEST_MODE: 'false',
        test_database_url: validLoopbackUrl,
      };

      loadIntegrationTestEnv(env, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });

      expect(env.COREERP_INTEGRATION_TEST_MODE).toBe('false');
      expect(env.test_database_url).toBe(validLoopbackUrl);
      expect(env.TEST_DATABASE_URL).toBeUndefined();
      expect(findExistingEnvKey(env, 'TEST_DATABASE_URL')).toBe('test_database_url');
    });

    it('keeps explicit process env precedence in scripts/run-integration-tests.mjs buildIntegrationChildEnv and loads additional safe file vars', () => {
      const tmpRoot = makeTempRoot();
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        [
          `TEST_DATABASE_URL="${validLocalhostUrl}"`,
          'DATABASE_URL="postgresql://prod:BadSecret@localhost:5432/core_erp"',
          'INTEGRATION_EXTRA_FLAG=from_env_file',
        ].join('\n'),
        'utf-8'
      );

      // Case A: Explicit TEST_DATABASE_URL in baseEnv wins over .env.integration-test
      const { childEnv: overrideChild } = buildIntegrationChildEnv(
        {
          TEST_DATABASE_URL: validLoopbackUrl,
          DATABASE_URL: 'postgresql://erp_user:DevPass@localhost:5432/core_erp',
        },
        { projectRoot: tmpRoot }
      );
      expect(overrideChild.TEST_DATABASE_URL).toBe(validLoopbackUrl);
      expect(overrideChild.INTEGRATION_EXTRA_FLAG).toBe('from_env_file');
      expect(overrideChild.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(overrideChild.NODE_ENV).toBe('test');
      expect(overrideChild.DATABASE_URL).toBeUndefined();

      // Case B: Unset TEST_DATABASE_URL falls back cleanly to .env.integration-test
      const { childEnv: fileChild } = buildIntegrationChildEnv(
        { DATABASE_URL: 'postgresql://erp_user:DevPass@localhost:5432/core_erp' },
        { projectRoot: tmpRoot }
      );
      expect(fileChild.TEST_DATABASE_URL).toBe(validLocalhostUrl);
      expect(fileChild.INTEGRATION_EXTRA_FLAG).toBe('from_env_file');
      expect(fileChild.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(fileChild.DATABASE_URL).toBeUndefined();
    });
  });

  describe('3. Missing Configuration & Fail-Clearly Safety', () => {
    it('fails clearly when .env.integration-test is missing and TEST_DATABASE_URL is unset instead of falling back to another database', () => {
      const tmpRoot = makeTempRoot();
      const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };

      loadIntegrationTestEnv(env, {
        projectRoot: tmpRoot,
        enableIntegrationMode: true,
      });

      expect(env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(env.TEST_DATABASE_URL).toBeUndefined();
      expect(env.DATABASE_URL).toBeUndefined();

      // Direct Vitest path: configureTestEnvironment fails closed with actionable message
      expect(() => configureTestEnvironment(env, { config: vi.fn() }, tmpRoot)).toThrow(
        /TEST_DATABASE_URL is required in integration test mode[\s\S]*\.env\.integration-test/
      );
      // Never falls back to standard unit-test port 5433 or dev port 5432
      expect(env.DATABASE_URL).toBeUndefined();

      // Runner path: buildIntegrationChildEnv and runIntegrationTests fail before spawning anything
      expect(() => buildIntegrationChildEnv({}, { projectRoot: tmpRoot })).toThrow(
        /TEST_DATABASE_URL is required to run CoreERP integration tests/
      );

      const spawnSpy = vi.fn();
      const stderrChunks: string[] = [];
      const exitCode = runIntegrationTests(['tests/integration/phase5a-employee-resignation-pg.test.ts'], {
        env: {},
        projectRoot: tmpRoot,
        spawnFn: spawnSpy,
        stderr: {
          write: (chunk: string) => {
            stderrChunks.push(chunk);
            return true;
          },
        },
      });
      expect(exitCode).toBe(1);
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(stderrChunks.join('')).toMatch(/TEST_DATABASE_URL is required/);
    });

    it('rejects unapproved database URLs loaded from .env.integration-test without exposing credentials', () => {
      const tmpRoot = makeTempRoot();
      const secret = 'UltraSecretLeakedPasswordCheck_9911!';
      fs.writeFileSync(
        path.join(tmpRoot, '.env.integration-test'),
        `TEST_DATABASE_URL="postgresql://erp_user:${secret}@localhost:5432/core_erp"\n`,
        'utf-8'
      );

      const env: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      loadIntegrationTestEnv(env, { projectRoot: tmpRoot, enableIntegrationMode: true });

      let caughtDirect = '';
      try {
        configureTestEnvironment(env, { config: vi.fn() }, tmpRoot);
      } catch (err) {
        caughtDirect = err instanceof Error ? err.message : String(err);
      }
      expect(caughtDirect).toMatch(/Dedicated integration test must run on port 5434/);
      expect(caughtDirect).not.toContain(secret);

      let caughtRunner = '';
      try {
        buildIntegrationChildEnv({}, { projectRoot: tmpRoot });
      } catch (err) {
        caughtRunner = err instanceof Error ? err.message : String(err);
      }
      expect(caughtRunner).toMatch(/Unapproved port "5432"/);
      expect(caughtRunner).not.toContain(secret);
    });
  });

  describe('4. Database-Unavailable Behavior & Phase 5A PG16 Fail-Closed Contract', () => {
    it('throws [INTEGRATION DB SETUP FAILED] instead of skipping when PostgreSQL 16 is unavailable in integration mode', () => {
      const skipSpy = vi.fn();

      expect(() =>
        assertIntegrationDbReady(
          { skip: skipSpy },
          {
            isDbConnected: false,
            blockedReason: 'PostgreSQL 16 integration database is unreachable at localhost:5434 (ECONNREFUSED).',
            env: { COREERP_INTEGRATION_TEST_MODE: 'true' },
          }
        )
      ).toThrow(/\[INTEGRATION DB SETUP FAILED\][\s\S]*localhost:5434 \(ECONNREFUSED\)/);

      expect(skipSpy).not.toHaveBeenCalled();

      // Target validator also confirms valid localhost:5434 URL never leaks password in reason
      const validTarget = validateIntegrationDatabaseTarget({
        integrationMode: 'true',
        testDatabaseUrl: validLocalhostUrl,
        databaseUrl: undefined,
        suiteLabel: 'Phase 5A Employee Resignation integration test',
      });
      expect(validTarget.status).toBe('valid');
    });

    it('ensures Phase 5A PG16 test fails clearly via assertIntegrationDbReady instead of bare ctx.skip() and sanitizes connection errors', () => {
      const phase5aSource = fs.readFileSync(
        path.resolve(process.cwd(), 'tests/integration/phase5a-employee-resignation-pg.test.ts'),
        'utf-8'
      );

      expect(phase5aSource).toContain('assertIntegrationDbReady(ctx,');
      expect(phase5aSource).toContain('sanitizeDatabaseError(');
      expect(phase5aSource).not.toContain('ctx.skip(');
    });
  });

  describe('5. Unit-Test Isolation & Repository Safety Invariants', () => {
    it('does NOT enable COREERP_INTEGRATION_TEST_MODE for unit tests and scopes integration-setup.ts strictly to tests/integration/**', () => {
      // Currently executing inside a unit test file under tests/unit/**
      expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBeUndefined();

      const vitestConfigSource = fs.readFileSync(
        path.resolve(process.cwd(), 'vitest.config.ts'),
        'utf-8'
      );
      expect(vitestConfigSource).toContain("include: ['tests/unit/**/*.test.{ts,tsx}']");
      expect(vitestConfigSource).toContain("include: ['tests/integration/**/*.test.{ts,tsx}']");
      expect(vitestConfigSource).toContain("setupFiles: ['./tests/integration-setup.ts', './tests/setup.ts']");

      // Unit project must NOT include integration-setup.ts
      const unitProjectMatch = vitestConfigSource.match(/name:\s*'unit'[\s\S]*?setupFiles:\s*\[([^\]]+)\]/);
      expect(unitProjectMatch).not.toBeNull();
      expect(unitProjectMatch![1]).not.toContain('integration-setup');
      expect(unitProjectMatch![1]).toContain('./tests/setup.ts');

      // Contract project must NOT include integration-setup.ts and must cover all 3 DB-independent contract suites
      const contractProjectMatch = vitestConfigSource.match(/name:\s*'contract'[\s\S]*?setupFiles:\s*\[([^\]]+)\]/);
      expect(contractProjectMatch).not.toBeNull();
      expect(contractProjectMatch![1]).not.toContain('integration-setup');
      expect(contractProjectMatch![1]).toContain('./tests/setup.ts');
      expect(vitestConfigSource).toContain("'tests/integration/api-error-handling.test.ts'");
      expect(vitestConfigSource).toContain("'tests/integration/database-unavailable.test.ts'");
      expect(vitestConfigSource).toContain("'tests/integration/health-endpoints.test.ts'");

      // Integration project must exclude DB_INDEPENDENT_CONTRACT_TESTS so they are never forced into PG integration mode
      const integrationProjectMatch = vitestConfigSource.match(/name:\s*'integration'[\s\S]*?setupFiles:\s*\[([^\]]+)\]/);
      expect(integrationProjectMatch).not.toBeNull();
      expect(integrationProjectMatch![0]).toContain('...DB_INDEPENDENT_CONTRACT_TESTS');
      expect(integrationProjectMatch![1]).toContain('./tests/integration-setup.ts');

      // .env.integration-test remains excluded from Git
      const gitignoreSource = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf-8');
      expect(gitignoreSource).toMatch(/^\.env\.integration-test$/m);
    });

    it('classifies every file under tests/integration/ accurately between DB-independent contract tests and genuine PostgreSQL integration tests', () => {
      const dbIndependentSet = new Set([
        'api-error-handling.test.ts',
        'database-unavailable.test.ts',
        'health-endpoints.test.ts',
      ]);

      const integrationDir = path.resolve(process.cwd(), 'tests/integration');
      const integrationFiles = fs
        .readdirSync(integrationDir)
        .filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.tsx'))
        .sort();

      expect(integrationFiles.length).toBeGreaterThan(dbIndependentSet.size);

      for (const file of integrationFiles) {
        const source = fs.readFileSync(path.join(integrationDir, file), 'utf-8');
        const usesPgIntegrationHarness =
          /COREERP_INTEGRATION_TEST_MODE|validateIntegrationDatabaseTarget|TEST_DATABASE_URL|configureIntegrationPrismaClient/.test(
            source
          );

        if (dbIndependentSet.has(file)) {
          // DB-independent contract tests must never require PostgreSQL integration mode or TEST_DATABASE_URL
          expect(usesPgIntegrationHarness, `${file} should remain DB-independent`).toBe(false);
        } else {
          // Every non-contract file in tests/integration/ must be a genuine PostgreSQL integration test
          expect(
            usesPgIntegrationHarness,
            `${file} in tests/integration/ must be a genuine PG integration test or be listed in DB_INDEPENDENT_CONTRACT_TESTS`
          ).toBe(true);
        }
      }
    });

    it('verifies clean CI contract tests succeed without TEST_DATABASE_URL while genuine PostgreSQL integration tests still fail closed when TEST_DATABASE_URL is missing', async () => {
      const { spawnSync } = await import('node:child_process');
      const { resolveVitestCliPath } = await import('../../scripts/run-integration-tests.mjs');
      const vitestCli = resolveVitestCliPath();

      // Build a clean CI-like environment with NO TEST_DATABASE_URL, NO DATABASE_URL, and NO COREERP_INTEGRATION_TEST_MODE
      const cleanCiEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test' };
      for (const key of Object.keys(cleanCiEnv)) {
        const upper = key.toUpperCase();
        if (
          upper === 'TEST_DATABASE_URL' ||
          upper === 'DATABASE_URL' ||
          upper === 'COREERP_INTEGRATION_TEST_MODE'
        ) {
          delete cleanCiEnv[key];
        }
      }

      // 1. All 3 DB-independent contract tests pass without TEST_DATABASE_URL
      const contractRun = spawnSync(
        process.execPath,
        [
          vitestCli,
          'run',
          'tests/integration/api-error-handling.test.ts',
          'tests/integration/database-unavailable.test.ts',
          'tests/integration/health-endpoints.test.ts',
        ],
        {
          cwd: process.cwd(),
          env: cleanCiEnv,
          encoding: 'utf-8',
        }
      );
      expect(contractRun.status, contractRun.stderr || contractRun.stdout).toBe(0);
      expect(contractRun.stdout).not.toContain('TEST_DATABASE_URL is required');

      // 2. Genuine PostgreSQL integration test still fails closed when TEST_DATABASE_URL is missing
      const tmpNoEnvRoot = makeTempRoot();
      const missingConfigEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      loadIntegrationTestEnv(missingConfigEnv, {
        projectRoot: tmpNoEnvRoot,
        enableIntegrationMode: true,
      });
      expect(missingConfigEnv.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(() =>
        configureTestEnvironment(missingConfigEnv, { config: vi.fn() }, tmpNoEnvRoot)
      ).toThrow(/\[DATABASE SAFETY VIOLATION\] TEST_DATABASE_URL is required in integration test mode/);
    }, 30000);

    it('parses quoted, unquoted, export-prefixed, and commented env lines accurately', () => {
      expect(parseEnvValue('  "hello world"  # trailing')).toBe('hello world');
      expect(parseEnvValue("  'single quoted' ")).toBe('single quoted');
      expect(parseEnvValue('plain_value   # comment')).toBe('plain_value');
      expect(parseEnvValue('postgresql://u:p#hash@localhost:5434/core_erp_integration_test')).toBe(
        'postgresql://u:p#hash@localhost:5434/core_erp_integration_test'
      );

      const parsed = parseIntegrationEnvContent(
        [
          '# comment line',
          'INVALID-KEY=1',
          'export TEST_DATABASE_URL="postgresql://u:p@localhost:5434/core_erp_integration_test"',
          'DATABASE_URL=postgresql://u:p@localhost:5432/core_erp',
          'CUSTOM_VAR=ok',
        ].join('\n')
      );
      expect(parsed.entries).toEqual({
        TEST_DATABASE_URL: 'postgresql://u:p@localhost:5434/core_erp_integration_test',
        CUSTOM_VAR: 'ok',
      });
      expect(parsed.blockedKeys).toEqual(['DATABASE_URL']);
    });
  });
});
