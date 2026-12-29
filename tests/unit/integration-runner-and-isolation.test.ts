import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  normalizeDatabaseUrl as normalizeRunnerUrl,
  redactDatabaseUrl,
  validateIntegrationTestDatabaseUrl,
  readIntegrationUrlFromDedicatedEnvFile,
  buildIntegrationChildEnv,
  resolveVitestCliPath,
  resolvePrismaCliPath,
  resolveTsxCliPath,
  isGeneratedPrismaClientSynced,
  ensureIntegrationMigrationsApplied,
  ensurePrismaClientGenerated,
  resolveIntegrationVitestTargets,
  runIntegrationTests,
} from '../../scripts/run-integration-tests.mjs';
import { runIsolatedTargetMigration } from '../../src/server/db/isolated-migrator.js';
import {
  getExpectedPrismaMigrations,
  validateAppliedMigrations,
} from '../../src/server/db/staging-safety.js';
import { assertIntegrationDbReady } from '../helpers/integration-fixture-manager.js';
import {
  buildUnitChildEnv,
  runUnitTests,
} from '../../scripts/run-unit-tests.mjs';
import {
  APPROVED_STANDARD_TEST_DB_URL,
  configureTestEnvironment,
  isBlockedRepoEnvPath,
  installRepoDotenvFsGuard,
  restoreRepoDotenvFsGuard,
  withBlockedRepoDotenv,
  initializePrismaWithoutRepoDotenv,
  getUnexpectedUnitDbCalls,
  consumeUnexpectedUnitDbCalls,
  assertUnitFileNotInIntegrationMode,
  isPrismaClientSyncedWithSchema,
  assertPrismaClientSyncedWithSchema,
} from '../setup.js';
import {
  validateIsolatedUnitDbEnv,
  installUnitPrismaGuard,
} from '../helpers/unit-prisma-guard.js';
import {
  prisma,
  createPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';

const cjsRequire = createRequire(import.meta.url);
const cjsFs = cjsRequire('node:fs') as typeof fs;

describe('Cross-Platform Integration Runner & Vitest DB-Free Isolation Safety (DB-Free)', () => {
  const origEnv = { ...process.env };
  const validLocalhostUrl =
    'postgresql://erp_integration_user:SuperSecretIntegrationPass99!@localhost:5434/core_erp_integration_test?schema=public';
  const validLoopbackUrl =
    'postgres://erp_integration_user:SuperSecretIntegrationPass99!@127.0.0.1:5434/core_erp_integration_test';

  beforeEach(() => {
    resetPrismaClientForTesting();
    process.env = { ...origEnv };
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    resetPrismaClientForTesting();
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  describe('1. Integration Runner URL Validation & Credential Redaction', () => {
    it('accepts valid localhost and 127.0.0.1 port-5434 core_erp_integration_test URLs and strips surrounding quotes', () => {
      const resLocal = validateIntegrationTestDatabaseUrl(` "${validLocalhostUrl}" `);
      expect(resLocal.normalizedUrl).toBe(validLocalhostUrl);
      expect(resLocal.sanitizedUrl).toBe(
        'postgresql://erp_integration_user:*****@localhost:5434/core_erp_integration_test'
      );
      expect(resLocal.sanitizedUrl).not.toContain('SuperSecretIntegrationPass99!');

      const resLoopback = validateIntegrationTestDatabaseUrl(`'${validLoopbackUrl}'`);
      expect(resLoopback.normalizedUrl).toBe(validLoopbackUrl);
      expect(resLoopback.sanitizedUrl).toBe(
        'postgres://erp_integration_user:*****@127.0.0.1:5434/core_erp_integration_test'
      );
      expect(resLoopback.sanitizedUrl).not.toContain('SuperSecretIntegrationPass99!');
    });

    it('rejects missing, empty, or malformed URLs without leaking raw credentials', () => {
      expect(() => validateIntegrationTestDatabaseUrl(undefined)).toThrow(
        /TEST_DATABASE_URL is required/
      );
      expect(() => validateIntegrationTestDatabaseUrl('   ')).toThrow(
        /TEST_DATABASE_URL is required/
      );
      expect(() => validateIntegrationTestDatabaseUrl('""')).toThrow(
        /TEST_DATABASE_URL is required/
      );

      let caught: Error | undefined;
      try {
        validateIntegrationTestDatabaseUrl('not-a-url-with-SuperSecretIntegrationPass99!');
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeDefined();
      expect(caught!.message).toMatch(/Invalid or unparseable TEST_DATABASE_URL/);
      expect(caught!.message).not.toContain('SuperSecretIntegrationPass99!');
      expect(redactDatabaseUrl('not-a-url-with-SuperSecretIntegrationPass99!')).toBe(
        '[REDACTED_INVALID_URL]'
      );
      expect(normalizeRunnerUrl(' "abc" ')).toBe('abc');
    });

    it('rejects dev port 5432, unit port 5433, missing port, remote hosts, non-PostgreSQL protocols, and wrong DB names while redacting credentials', () => {
      const secret = 'UltraSensitiveDbSecret_8842!';
      const rejectedCases: Array<{ url: string; pattern: RegExp }> = [
        {
          url: `postgresql://erp_user:${secret}@localhost:5432/core_erp_integration_test`,
          pattern: /Unapproved port "5432"/,
        },
        {
          url: `postgresql://erp_test_user:${secret}@localhost:5433/core_erp_integration_test`,
          pattern: /Unapproved port "5433"/,
        },
        {
          url: `postgresql://erp_user:${secret}@localhost/core_erp_integration_test`,
          pattern: /Unapproved port "default"/,
        },
        {
          url: `postgresql://erp_integration_user:${secret}@prod.db.internal:5434/core_erp_integration_test`,
          pattern: /Unapproved host "prod\.db\.internal"/,
        },
        {
          url: `mysql://erp_integration_user:${secret}@localhost:5434/core_erp_integration_test`,
          pattern: /Forbidden protocol "mysql:"/,
        },
        {
          url: `postgresql://erp_integration_user:${secret}@127.0.0.1:5434/core_erp`,
          pattern: /Unapproved database "core_erp"/,
        },
        {
          url: `postgresql://erp_integration_user:${secret}@127.0.0.1:5434/core_erp_test`,
          pattern: /Unapproved database "core_erp_test"/,
        },
      ];

      for (const testCase of rejectedCases) {
        let errMessage = '';
        try {
          validateIntegrationTestDatabaseUrl(testCase.url);
        } catch (err) {
          errMessage = err instanceof Error ? err.message : String(err);
        }
        expect(errMessage).toMatch(testCase.pattern);
        expect(errMessage).not.toContain(secret);
      }
    });
  });

  describe('2. Integration Runner Child Environment & Direct Vitest Execution', () => {
    it('prepares child env with NODE_ENV=test, COREERP_INTEGRATION_TEST_MODE=true, and removes ALL case-insensitive DATABASE_URL variants', () => {
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://erp_user:dev_secret@localhost:5432/core_erp?schema=public',
        database_url: 'postgresql://erp_user:dev_secret@localhost:5432/core_erp?schema=public',
        Database_Url: 'postgresql://erp_user:dev_secret@localhost:5432/core_erp?schema=public',
        DaTaBaSe_UrL: 'postgresql://erp_user:dev_secret@localhost:5432/core_erp?schema=public',
        TEST_DATABASE_URL: ` "${validLoopbackUrl}" `,
      };

      const { childEnv } = buildIntegrationChildEnv(baseEnv);

      expect(childEnv.NODE_ENV).toBe('test');
      expect(childEnv.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(childEnv.TEST_DATABASE_URL).toBe(validLoopbackUrl);

      for (const key of Object.keys(childEnv)) {
        expect(key.toUpperCase()).not.toBe('DATABASE_URL');
      }
      // Base env object must not be mutated
      expect(baseEnv.DATABASE_URL).toContain(':5432/core_erp');
      expect(baseEnv.Database_Url).toContain(':5432/core_erp');
    });

    it('resolves local tsx & Vitest CLI JS entrypoints and invokes process.execPath directly without npx.cmd or shell: true', () => {
      const cliPath = resolveVitestCliPath();
      const tsxCli = resolveTsxCliPath();
      expect(fs.existsSync(cliPath)).toBe(true);
      expect(fs.existsSync(tsxCli)).toBe(true);
      expect(path.basename(cliPath)).toMatch(/vitest\.(mjs|js|cjs)$/);

      const mockSpawn = vi.fn().mockReturnValue({
        status: 0,
        signal: null,
        error: undefined,
      });
      const stderrChunks: string[] = [];
      const mockStderr = {
        write: (chunk: string) => {
          stderrChunks.push(chunk);
          return true;
        },
      };

      const exitCode = runIntegrationTests(
        ['tests/integration/concurrent-bank-account-default.test.ts'],
        {
          env: {
            DATABASE_URL: 'postgresql://erp_user:dev_pass@localhost:5432/core_erp',
            Database_Url: 'postgresql://erp_user:dev_pass@localhost:5432/core_erp',
            TEST_DATABASE_URL: validLoopbackUrl,
          },
          spawnFn: mockSpawn,
          execPath: '/usr/bin/node',
          tsxCliPath: tsxCli,
          vitestCliPath: cliPath,
          stderr: mockStderr,
        }
      );

      expect(exitCode).toBe(0);
      expect(stderrChunks).toEqual([]);
      expect(mockSpawn).toHaveBeenCalledTimes(2);

      // 1st spawn: isolated integration migration runner via local tsx CLI (no npx, no shell, no DATABASE_URL)
      const [migCmd, migArgs, migOpts] = mockSpawn.mock.calls[0];
      expect(migCmd).toBe('/usr/bin/node');
      expect(migCmd).not.toContain('npx');
      expect(migArgs).toEqual([
        tsxCli,
        path.resolve(process.cwd(), 'scripts', 'migrate-target-db.ts'),
        '--target',
        'integration',
        '--execute',
      ]);
      expect(migOpts.shell).toBeUndefined();
      expect(migOpts.env.DATABASE_URL).toBeUndefined();
      expect(migOpts.env.Database_Url).toBeUndefined();
      expect(migOpts.env.TEST_DATABASE_URL).toBe(validLoopbackUrl);

      // 2nd spawn: Vitest integration run
      const [cmd, args, spawnOpts] = mockSpawn.mock.calls[1];
      expect(cmd).toBe('/usr/bin/node');
      expect(cmd).not.toContain('npx');
      expect(args).toEqual([
        cliPath,
        'run',
        '--no-file-parallelism',
        'tests/integration/concurrent-bank-account-default.test.ts',
      ]);
      expect(spawnOpts.shell).toBeUndefined();
      expect(spawnOpts.stdio).toBe('inherit');
      expect(spawnOpts.env.NODE_ENV).toBe('test');
      expect(spawnOpts.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(spawnOpts.env.DATABASE_URL).toBeUndefined();
      expect(spawnOpts.env.Database_Url).toBeUndefined();
      expect(spawnOpts.env.TEST_DATABASE_URL).toBe(validLoopbackUrl);
    });

    it('fails before spawning when TEST_DATABASE_URL is invalid and reports spawn errors, signals, and non-zero status clearly', () => {
      const mockSpawn = vi.fn();
      const stderrChunks: string[] = [];
      const mockStderr = {
        write: (chunk: string) => {
          stderrChunks.push(chunk);
          return true;
        },
      };

      const invalidCode = runIntegrationTests(['tests/integration'], {
        env: {
          TEST_DATABASE_URL:
            'postgresql://erp_user:SecretLeakCheck77@localhost:5432/core_erp',
        },
        spawnFn: mockSpawn,
        stderr: mockStderr,
      });
      expect(invalidCode).toBe(1);
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(stderrChunks.join('')).toMatch(/Unapproved port "5432"/);
      expect(stderrChunks.join('')).not.toContain('SecretLeakCheck77');

      stderrChunks.length = 0;
      const einvalErr = Object.assign(new Error('spawnSync EINVAL'), { code: 'EINVAL' });
      const errCode = runIntegrationTests([], {
        env: { TEST_DATABASE_URL: validLocalhostUrl },
        spawnFn: vi
          .fn()
          .mockReturnValueOnce({ status: 0, signal: null, error: undefined })
          .mockReturnValueOnce({ status: null, signal: null, error: einvalErr }),
        vitestCliPath: '/fake/vitest.mjs',
        stderr: mockStderr,
      });
      expect(errCode).toBe(1);
      expect(stderrChunks.join('')).toMatch(/Failed to spawn Vitest.*EINVAL.*spawnSync EINVAL/);

      stderrChunks.length = 0;
      const sigCode = runIntegrationTests([], {
        env: { TEST_DATABASE_URL: validLocalhostUrl },
        spawnFn: vi
          .fn()
          .mockReturnValueOnce({ status: 0, signal: null, error: undefined })
          .mockReturnValueOnce({ status: null, signal: 'SIGTERM', error: undefined }),
        vitestCliPath: '/fake/vitest.mjs',
        stderr: mockStderr,
      });
      expect(sigCode).toBe(1);
      expect(stderrChunks.join('')).toMatch(/terminated by signal SIGTERM/);

      stderrChunks.length = 0;
      const failCode = runIntegrationTests([], {
        env: { TEST_DATABASE_URL: validLocalhostUrl },
        spawnFn: vi
          .fn()
          .mockReturnValueOnce({ status: 0, signal: null, error: undefined })
          .mockReturnValueOnce({ status: 2, signal: null, error: undefined }),
        vitestCliPath: '/fake/vitest.mjs',
        stderr: mockStderr,
      });
      expect(failCode).toBe(2);
    });

    it('configures package.json integration scripts to use scripts/run-integration-tests.mjs without npx.cmd or inline node -e', () => {
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf-8')
      );
      expect(pkg.scripts['test:integration']).toBe(
        'node scripts/run-integration-tests.mjs'
      );
      expect(pkg.scripts['test:integration:concurrency']).toBe(
        'node scripts/run-integration-tests.mjs tests/integration/concurrent-bank-account-default.test.ts'
      );
      expect(pkg.scripts['test:integration:key-rotation']).toBe(
        'node scripts/run-integration-tests.mjs tests/integration/key-rotation-reencryption.test.ts'
      );

      expect(pkg.scripts['test:integration:branding']).toBe(
        'node scripts/run-integration-tests.mjs tests/integration/phase11d-branding-pg.test.ts'
      );
      expect(pkg.scripts['test:integration:notifications']).toBe(
        'node scripts/run-integration-tests.mjs tests/integration/phase12b-notifications-pg.test.ts'
      );

      for (const key of [
        'test:integration',
        'test:integration:concurrency',
        'test:integration:key-rotation',
        'test:integration:branding',
        'test:integration:notifications',
      ]) {
        expect(pkg.scripts[key]).not.toContain('npx.cmd');
        expect(pkg.scripts[key]).not.toContain('node -e');
        expect(pkg.scripts[`pre${key}`]).toBe('prisma generate');
      }
    });

    it('detects stale Prisma Client schema drift and regenerates via local Prisma CLI before spawning Vitest', () => {
      const prismaCli = resolvePrismaCliPath();
      expect(fs.existsSync(prismaCli)).toBe(true);
      expect(isGeneratedPrismaClientSynced(process.cwd())).toBe(true);

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-prisma-sync-'));
      try {
        const canonicalDir = path.join(tmpRoot, 'prisma');
        const generatedDir = path.join(tmpRoot, 'node_modules', '.prisma', 'client');
        fs.mkdirSync(canonicalDir, { recursive: true });
        fs.mkdirSync(generatedDir, { recursive: true });

        const canonicalSchema = [
          'model Notification {',
          '  id           String  @id @db.Uuid',
          '  audience     NotificationAudience @default(ADMIN_ONLY)',
          '  targetUserId String? @db.Uuid',
          '}',
        ].join('\n');
        const staleSchema = [
          'model Notification {',
          '  id String @id @db.Uuid',
          '}',
        ].join('\n');

        fs.writeFileSync(path.join(canonicalDir, 'schema.prisma'), canonicalSchema, 'utf-8');
        fs.writeFileSync(path.join(generatedDir, 'schema.prisma'), staleSchema, 'utf-8');
        fs.writeFileSync(path.join(generatedDir, 'index.js'), 'module.exports = {};\n', 'utf-8');
        fs.writeFileSync(path.join(generatedDir, 'index.d.ts'), 'export {};\n', 'utf-8');

        expect(isGeneratedPrismaClientSynced(tmpRoot)).toBe(false);
        expect(isPrismaClientSyncedWithSchema(tmpRoot)).toBe(false);
        expect(() =>
          assertPrismaClientSyncedWithSchema(tmpRoot, {
            NODE_ENV: 'test',
            COREERP_INTEGRATION_TEST_MODE: 'true',
          })
        ).toThrow(/\[PRISMA CLIENT STALE\]/);

        const spawnCalls: Array<{ cmd: string; args: string[]; options: Record<string, unknown> }> =
          [];
        const mockSpawn = ((cmd: string, args: string[], options: Record<string, unknown>) => {
          spawnCalls.push({ cmd, args, options });
          return { status: 0, signal: null, error: undefined };
        }) as any;

        const exitCode = runIntegrationTests(['tests/integration/phase12b-notifications-pg.test.ts'], {
          env: { TEST_DATABASE_URL: validLoopbackUrl },
          spawnFn: mockSpawn,
          execPath: '/custom/node',
          tsxCliPath: '/fake/tsx.mjs',
          prismaCliPath: prismaCli,
          vitestCliPath: '/fake/vitest.mjs',
          projectRoot: tmpRoot,
          stderr: { write: () => true },
        });

        expect(exitCode).toBe(0);
        expect(spawnCalls).toHaveLength(3);
        // 1st spawn: isolated integration migrations via canonical scripts/migrate-target-db.ts
        expect(spawnCalls[0].cmd).toBe('/custom/node');
        expect(spawnCalls[0].args).toEqual([
          '/fake/tsx.mjs',
          path.resolve(process.cwd(), 'scripts', 'migrate-target-db.ts'),
          '--target',
          'integration',
          '--execute',
        ]);
        expect(spawnCalls[0].options.shell).toBeUndefined();
        // 2nd spawn: local Prisma CLI generate against canonical schema AFTER migration readiness
        expect(spawnCalls[1].cmd).toBe('/custom/node');
        expect(spawnCalls[1].args).toEqual([
          prismaCli,
          'generate',
          '--schema',
          path.resolve(tmpRoot, 'prisma', 'schema.prisma'),
        ]);
        expect(spawnCalls[1].options.shell).toBeUndefined();
        // 3rd spawn: Vitest integration run
        expect(spawnCalls[2].cmd).toBe('/custom/node');
        expect(spawnCalls[2].args).toEqual([
          '/fake/vitest.mjs',
          'run',
          '--no-file-parallelism',
          'tests/integration/phase12b-notifications-pg.test.ts',
        ]);

        // Fail closed: if Prisma Client regeneration fails after migration, Vitest must NOT be spawned
        const failSpawn = vi
          .fn()
          .mockReturnValueOnce({ status: 0, signal: null, error: undefined })
          .mockReturnValueOnce({ status: 1, signal: null, error: undefined });
        const stderrChunks: string[] = [];
        const failedCode = runIntegrationTests(['tests/integration/phase12b-notifications-pg.test.ts'], {
          env: { TEST_DATABASE_URL: validLoopbackUrl },
          spawnFn: failSpawn,
          execPath: '/custom/node',
          tsxCliPath: '/fake/tsx.mjs',
          prismaCliPath: prismaCli,
          vitestCliPath: '/fake/vitest.mjs',
          projectRoot: tmpRoot,
          stderr: {
            write: (chunk: string) => {
              stderrChunks.push(chunk);
              return true;
            },
          },
        });
        expect(failedCode).toBe(1);
        expect(failSpawn).toHaveBeenCalledTimes(2);
        expect(stderrChunks.join('')).toMatch(/Prisma Client generation failed/);

        // Unit runner also auto-regenerates stale Prisma Client before spawning Vitest
        const unitSpawnCalls: Array<{ cmd: string; args: string[] }> = [];
        const unitExit = runUnitTests(['tests/unit/phase12b-notifications.test.ts'], {
          env: { PATH: '/usr/bin' },
          spawnFn: ((cmd: string, args: string[]) => {
            unitSpawnCalls.push({ cmd, args });
            return { status: 0, signal: null, error: undefined };
          }) as any,
          execPath: '/custom/node',
          prismaCliPath: prismaCli,
          vitestCliPath: '/fake/vitest.mjs',
          projectRoot: tmpRoot,
          stderr: { write: () => true },
        });
        expect(unitExit).toBe(0);
        expect(unitSpawnCalls).toHaveLength(2);
        expect(unitSpawnCalls[0].args).toEqual([
          prismaCli,
          'generate',
          '--schema',
          path.resolve(tmpRoot, 'prisma', 'schema.prisma'),
        ]);
        expect(unitSpawnCalls[1].args).toEqual([
          '/fake/vitest.mjs',
          'run',
          'tests/unit/phase12b-notifications.test.ts',
        ]);

        // After syncing generated schema (even with Prisma whitespace formatting), sync check passes
        const formattedGeneratedSchema = [
          'model Notification {',
          '  id String @id @db.Uuid',
          '  audience NotificationAudience @default(ADMIN_ONLY)',
          '  targetUserId String? @db.Uuid',
          '}',
          '',
        ].join('\r\n');
        fs.writeFileSync(path.join(generatedDir, 'schema.prisma'), formattedGeneratedSchema, 'utf-8');
        expect(isGeneratedPrismaClientSynced(tmpRoot)).toBe(true);
        expect(
          ensurePrismaClientGenerated({
            projectRoot: tmpRoot,
            spawnFn: failSpawn,
          })
        ).toEqual({ status: 0, regenerated: false });
        expect(() =>
          assertPrismaClientSyncedWithSchema(tmpRoot, {
            NODE_ENV: 'test',
            COREERP_INTEGRATION_TEST_MODE: 'true',
          })
        ).not.toThrow();
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('3. tests/setup.ts Explicit Integration Mode & DB-Free Normal Mode Isolation', () => {
    it('does NOT auto-enable integration mode when TEST_DATABASE_URL (port 5434) is set without COREERP_INTEGRATION_TEST_MODE=true, and removes it after validation', () => {
      const simulatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        TEST_DATABASE_URL: ` "${validLoopbackUrl}" `,
      };

      const outcome = configureTestEnvironment(simulatedEnv, { config: vi.fn() });

      expect(outcome.isIntegrationMode).toBe(false);
      expect(simulatedEnv.COREERP_INTEGRATION_TEST_MODE).toBeUndefined();
      expect(simulatedEnv.TEST_DATABASE_URL).toBeUndefined();
      expect(simulatedEnv.DATABASE_URL).toBe(APPROVED_STANDARD_TEST_DB_URL);

      process.env.DATABASE_URL = simulatedEnv.DATABASE_URL;
      delete process.env.TEST_DATABASE_URL;
      delete process.env.COREERP_INTEGRATION_TEST_MODE;
      expect(() => validateIsolatedUnitDbEnv()).not.toThrow();
    });

    it('still fails closed in normal DB-free mode when TEST_DATABASE_URL targets forbidden port 5432 or remote host', () => {
      expect(() =>
        configureTestEnvironment(
          {
            NODE_ENV: 'test',
            TEST_DATABASE_URL: 'postgresql://u:p@localhost:5432/core_erp',
          },
          { config: vi.fn() }
        )
      ).toThrow(/Dedicated integration test must run on port 5434/);

      expect(() =>
        configureTestEnvironment(
          {
            NODE_ENV: 'test',
            TEST_DATABASE_URL: 'postgresql://u:p@db.prod.local:5434/core_erp_integration_test',
          },
          { config: vi.fn() }
        )
      ).toThrow(/Unapproved database host in TEST_DATABASE_URL/);
    });

    it('fails closed in explicit integration mode when DATABASE_URL is defined (never silently deletes before validation)', () => {
      const simulatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        COREERP_INTEGRATION_TEST_MODE: 'true',
        DATABASE_URL: 'postgresql://erp_user:dev_pass@localhost:5432/core_erp',
        TEST_DATABASE_URL: validLoopbackUrl,
      };

      expect(() => configureTestEnvironment(simulatedEnv, { config: vi.fn() })).toThrow(
        /Conflicting DATABASE_URL detected in integration test mode/
      );
      expect(simulatedEnv.DATABASE_URL).toBe(
        'postgresql://erp_user:dev_pass@localhost:5432/core_erp'
      );
    });

    it('prevents integration-mode dotenv.config from loading repository .env or prisma/.env while allowing non-repo files', () => {
      const repoRoot = path.resolve('/fake-repo');
      const simulatedEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'test',
        COREERP_INTEGRATION_TEST_MODE: 'true',
        TEST_DATABASE_URL: ` '${validLocalhostUrl}' `,
      };
      const underlyingConfig = vi.fn((_options?: { path?: string | string[] | URL }) => {
        simulatedEnv.DATABASE_URL = 'postgresql://erp_user:dev@localhost:5432/core_erp';
        return { parsed: { DATABASE_URL: simulatedEnv.DATABASE_URL } };
      });
      const fakeDotenv = { config: underlyingConfig };

      const outcome = configureTestEnvironment(simulatedEnv, fakeDotenv, repoRoot);

      expect(outcome.isIntegrationMode).toBe(true);
      expect(simulatedEnv.TEST_DATABASE_URL).toBe(validLocalhostUrl);
      expect(simulatedEnv.DATABASE_URL).toBeUndefined();

      // Default dotenv.config() (repo .env) and explicit repo .env / prisma/.env must NOT invoke underlying loader
      expect(fakeDotenv.config()).toEqual({ parsed: {} });
      expect(fakeDotenv.config({ path: path.join(repoRoot, '.env') })).toEqual({ parsed: {} });
      expect(fakeDotenv.config({ path: path.join(repoRoot, 'prisma', '.env') })).toEqual({
        parsed: {},
      });
      expect(underlyingConfig).not.toHaveBeenCalled();
      expect(simulatedEnv.DATABASE_URL).toBeUndefined();

      // Explicit non-repo file (e.g. .env.integration-test) is NOT blocked
      const nonRepoEnv = {
        config: vi.fn((_options?: { path?: string | string[] | URL }) => ({
          parsed: { CUSTOM: '1' },
        })),
      };
      configureTestEnvironment(
        {
          NODE_ENV: 'test',
          COREERP_INTEGRATION_TEST_MODE: 'true',
          TEST_DATABASE_URL: validLocalhostUrl,
        },
        nonRepoEnv,
        repoRoot
      );
      expect(
        nonRepoEnv.config({ path: path.join(repoRoot, '.env.integration-test') })
      ).toEqual({ parsed: { CUSTOM: '1' } });
    });
  });

  describe('4. Scoped, Reversible Prisma Internal Dotenv Prevention (Zero Permanent Global Override)', () => {
    it('blocks ONLY repository root .env and prisma/.env on both POSIX and Windows while allowing .env.integration-test, .env.example, and temp .env files', () => {
      // POSIX paths
      expect(isBlockedRepoEnvPath('/workspace/coreerp/.env', '/workspace/coreerp', 'linux')).toBe(
        true
      );
      expect(
        isBlockedRepoEnvPath('/workspace/coreerp/prisma/.env', '/workspace/coreerp', 'linux')
      ).toBe(true);
      expect(isBlockedRepoEnvPath('.env', '/workspace/coreerp', 'linux')).toBe(true);
      expect(isBlockedRepoEnvPath('prisma/.env', '/workspace/coreerp', 'linux')).toBe(true);

      // Must NOT block non-target env files on POSIX
      expect(
        isBlockedRepoEnvPath(
          '/workspace/coreerp/.env.integration-test',
          '/workspace/coreerp',
          'linux'
        )
      ).toBe(false);
      expect(
        isBlockedRepoEnvPath('/workspace/coreerp/.env.example', '/workspace/coreerp', 'linux')
      ).toBe(false);
      expect(isBlockedRepoEnvPath('/tmp/test-run/.env', '/workspace/coreerp', 'linux')).toBe(false);

      // Windows mixed-case drive/path matching
      expect(isBlockedRepoEnvPath('c:\\CoreERP\\.env', 'C:\\CoreERP', 'win32')).toBe(true);
      expect(
        isBlockedRepoEnvPath('C:\\coreerp\\prisma\\.env', 'C:\\CoreERP', 'win32')
      ).toBe(true);
      expect(
        isBlockedRepoEnvPath(
          'C:\\CoreERP\\node_modules\\.prisma\\client\\..\\..\\..\\.env',
          'C:\\CoreERP',
          'win32'
        )
      ).toBe(true);

      // Must NOT block non-target env files on Windows
      expect(
        isBlockedRepoEnvPath('C:\\CoreERP\\.env.integration-test', 'C:\\CoreERP', 'win32')
      ).toBe(false);
      expect(
        isBlockedRepoEnvPath('C:\\CoreERP\\.env.example', 'C:\\CoreERP', 'win32')
      ).toBe(false);
      expect(isBlockedRepoEnvPath('C:\\Temp\\unit\\.env', 'C:\\CoreERP', 'win32')).toBe(false);
    });

    it('wraps fs.existsSync idempotently, scopes strictly to NODE_ENV=test, and restores the exact original function immediately', () => {
      const originalExistsSync = vi.fn(() => true) as unknown as typeof fs.existsSync;
      const mockFs = { existsSync: originalExistsSync };
      const testEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      const fakeRoot = path.resolve(os.tmpdir(), 'fake-coreerp-root');

      // Nested installs are reference-counted and idempotent
      const release1 = installRepoDotenvFsGuard(fakeRoot, mockFs, testEnv);
      const wrappedRef = mockFs.existsSync;
      expect(wrappedRef).not.toBe(originalExistsSync);

      const release2 = installRepoDotenvFsGuard(fakeRoot, mockFs, testEnv);
      expect(mockFs.existsSync).toBe(wrappedRef);

      // Only repo .env and prisma/.env are blocked while NODE_ENV === 'test'
      expect(mockFs.existsSync(path.join(fakeRoot, '.env'))).toBe(false);
      expect(mockFs.existsSync(path.join(fakeRoot, 'prisma', '.env'))).toBe(false);
      expect(mockFs.existsSync(path.join(fakeRoot, '.env.integration-test'))).toBe(true);
      expect(mockFs.existsSync(path.join(fakeRoot, '.env.example'))).toBe(true);
      expect(mockFs.existsSync(path.join(os.tmpdir(), 'other-dir', '.env'))).toBe(true);

      // Narrowly scoped to NODE_ENV=test: production runtime is never blocked
      testEnv.NODE_ENV = 'production';
      expect(mockFs.existsSync(path.join(fakeRoot, '.env'))).toBe(true);
      testEnv.NODE_ENV = 'test';

      // Releasing inner scope keeps guard active until outer scope releases
      release2();
      expect(mockFs.existsSync).toBe(wrappedRef);
      release1();
      expect(mockFs.existsSync).toBe(originalExistsSync);

      // Also restores cleanly if callback throws inside withBlockedRepoDotenv
      expect(() =>
        withBlockedRepoDotenv(
          () => {
            expect(mockFs.existsSync).not.toBe(originalExistsSync);
            throw new Error('boom');
          },
          { repoRoot: fakeRoot, fsModule: mockFs, env: testEnv }
        )
      ).toThrow('boom');
      expect(mockFs.existsSync).toBe(originalExistsSync);

      // Force restore is safe when already restored
      restoreRepoDotenvFsGuard(mockFs, true);
      expect(mockFs.existsSync).toBe(originalExistsSync);
    });

    it('prevents Prisma top-level warnEnvConflicts from reading repo .env and immediately restores fs.existsSync', () => {
      const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-prisma-dotenv-'));
      try {
        const tempRepoEnv = path.join(tempRepo, '.env');
        const tempPrismaDir = path.join(tempRepo, 'prisma');
        const tempPrismaEnv = path.join(tempPrismaDir, '.env');
        const tempIntegrationEnv = path.join(tempRepo, '.env.integration-test');
        const tempExampleEnv = path.join(tempRepo, '.env.example');

        fs.mkdirSync(tempPrismaDir, { recursive: true });
        fs.writeFileSync(
          tempRepoEnv,
          'DATABASE_URL="postgresql://erp_user:dev_pass@localhost:5432/core_erp?schema=public"\n',
          'utf-8'
        );
        fs.writeFileSync(
          tempPrismaEnv,
          'DATABASE_URL="postgresql://erp_user:dev_pass@localhost:5432/core_erp?schema=public"\n',
          'utf-8'
        );
        fs.writeFileSync(tempIntegrationEnv, 'INTEGRATION_MARKER=1\n', 'utf-8');
        fs.writeFileSync(tempExampleEnv, 'EXAMPLE_MARKER=1\n', 'utf-8');

        delete process.env.DATABASE_URL;
        process.env.NODE_ENV = 'test';
        process.env.COREERP_INTEGRATION_TEST_MODE = 'true';

        const originalRealExistsSync = cjsFs.existsSync;
        const { warnEnvConflicts } = cjsRequire('@prisma/client/runtime/library.js') as {
          warnEnvConflicts: (paths: {
            rootEnvPath: string | null;
            schemaEnvPath: string | null;
          }) => void;
        };

        withBlockedRepoDotenv(
          () => {
            // Non-target files remain visible even during the temporary guard scope
            expect(cjsFs.existsSync(tempIntegrationEnv)).toBe(true);
            expect(cjsFs.existsSync(tempExampleEnv)).toBe(true);

            // Simulate Prisma's top-level import warnEnvConflicts against tempRepo/.env and tempRepo/prisma/.env
            warnEnvConflicts({
              rootEnvPath: tempRepoEnv,
              schemaEnvPath: tempPrismaEnv,
            });
          },
          { repoRoot: tempRepo, fsModule: cjsFs, env: process.env }
        );

        // DATABASE_URL was NEVER populated from repo .env or prisma/.env
        expect(process.env.DATABASE_URL).toBeUndefined();
        // Global fs.existsSync was immediately restored (no permanent override)
        expect(cjsFs.existsSync).toBe(originalRealExistsSync);
        expect(cjsFs.existsSync(tempRepoEnv)).toBe(true);
      } finally {
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    });

    it('pre-initializes @prisma/client with guarded PrismaClient constructor, leaves no permanent fs override, and prevents PrismaClient construction from populating DATABASE_URL', () => {
      const initResult = initializePrismaWithoutRepoDotenv(process.cwd(), cjsFs, process.env);
      expect(initResult.initialized).toBe(true);
      expect(initResult.guardActiveAfter).toBe(false);

      // ESM-imported PrismaClient receives the guarded constructor installed by tests/setup.ts
      expect((PrismaClient as any)[Symbol.for('coreerp.test.prismaCtorGuarded')]).toBe(true);

      const originalRealExistsSync = cjsFs.existsSync;
      const probedByUnderlyingFs: string[] = [];
      const spyExistsSync: typeof fs.existsSync = (targetPath: fs.PathLike) => {
        probedByUnderlyingFs.push(String(targetPath));
        return originalRealExistsSync.call(cjsFs, targetPath);
      };

      // Integration mode: constructing BOTH direct new PrismaClient(...) and createPrismaClient()
      // (without calling $connect()) must block repo .env / prisma/.env probes from reaching the
      // underlying fs.existsSync, never populate DATABASE_URL, and restore fs.existsSync immediately.
      process.env.NODE_ENV = 'test';
      process.env.COREERP_INTEGRATION_TEST_MODE = 'true';
      delete process.env.DATABASE_URL;
      process.env.TEST_DATABASE_URL = validLoopbackUrl;

      cjsFs.existsSync = spyExistsSync;
      try {
        const directClient = new PrismaClient({
          datasources: { db: { url: validLoopbackUrl } },
        });
        expect(typeof directClient.$connect).toBe('function');
        expect(typeof directClient.$disconnect).toBe('function');
        expect((directClient as any)._engineConfig?.overrideDatasources?.db?.url).toBe(
          validLoopbackUrl
        );
        expect(process.env.DATABASE_URL).toBeUndefined();
        // Immediately restored to the exact pre-constructor reference (no permanent fs override)
        expect(cjsFs.existsSync).toBe(spyExistsSync);

        const factoryClient = createPrismaClient();
        const resolvedUrl = (factoryClient as any)._engineConfig?.overrideDatasources?.db?.url;
        expect(resolvedUrl).toBe(validLoopbackUrl);
        expect(process.env.DATABASE_URL).toBeUndefined();
        expect(cjsFs.existsSync).toBe(spyExistsSync);

        // Neither constructor ever allowed repo root `.env` or `prisma/.env` to reach underlying fs.existsSync
        const leakedBlockedProbes = probedByUnderlyingFs.filter((p) =>
          isBlockedRepoEnvPath(p, process.cwd())
        );
        expect(leakedBlockedProbes).toEqual([]);
      } finally {
        cjsFs.existsSync = originalRealExistsSync;
      }

      expect(cjsFs.existsSync).toBe(originalRealExistsSync);
    });
  });

  describe('5. Non-Integration Prisma Client Isolation & Dotenv Contamination Prevention', () => {
    it('never selects TEST_DATABASE_URL in non-integration test mode even when DATABASE_URL is unset', () => {
      delete process.env.COREERP_INTEGRATION_TEST_MODE;
      delete process.env.DATABASE_URL;
      process.env.TEST_DATABASE_URL = validLoopbackUrl;

      const client = createPrismaClient();
      const resolvedUrl = (client as any)._engineConfig?.overrideDatasources?.db?.url;

      expect(resolvedUrl).toBe(APPROVED_STANDARD_TEST_DB_URL);
      expect(resolvedUrl).toContain(':5433/core_erp_test');
      expect(resolvedUrl).not.toContain(':5434');
      expect(resolvedUrl).not.toContain('core_erp_integration_test');
    });

    it('skips dotenv.config() during test/Vitest runtimes and removes stale port-5433 TEST_DATABASE_URL from generated .env templates', () => {
      const envSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/server/config/env.ts'),
        'utf-8'
      );
      const devSyncSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/server/db/dev-credential-sync.ts'),
        'utf-8'
      );

      expect(envSource).toMatch(
        /process\.env\.NODE_ENV === 'test' \|\| process\.env\.VITEST === 'true'/
      );
      expect(envSource).not.toContain('localhost:5433/core_erp_test');
      expect(devSyncSource).not.toContain('localhost:5433/core_erp_test');
    });
  });

  describe('6. Legacy Integration Suites Require Explicit Integration Mode & Safe Skip Behavior', () => {
    const legacySuites = [
      'tests/integration/concurrent-bank-account-default.test.ts',
      'tests/integration/key-rotation-reencryption.test.ts',
    ];

    it.each(legacySuites)(
      '%s gates strictly on COREERP_INTEGRATION_TEST_MODE === true, skips with BLOCKED / NOT RUN, rejects any defined DATABASE_URL via shared target validation, and asserts DATABASE_URL remains undefined without silent post-hoc deletion',
      (relativePath) => {
        const source = fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf-8');
        const helperSource = fs.readFileSync(
          path.resolve(process.cwd(), 'tests/helpers/integration-fixture-manager.ts'),
          'utf-8'
        );

        // Delegates integration target validation to the shared safety helper with explicit env inputs
        expect(source).toContain('validateIntegrationDatabaseTarget({');
        expect(source).toContain('integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE');
        expect(source).toContain('testDatabaseUrl: process.env.TEST_DATABASE_URL');
        expect(source).toContain('databaseUrl: process.env.DATABASE_URL');

        // Safe skip behavior using BLOCKED / NOT RUN and ctx.skip
        expect(source).toContain('[BLOCKED / NOT RUN]');
        expect(source).toContain('ctx.skip(blockedReason)');

        // Shared validator enforces explicit opt-in, unset DATABASE_URL, protocol, localhost/127.0.0.1, port 5434, and database name
        expect(helperSource).toContain("input.integrationMode === 'true'");
        expect(helperSource).toContain("if (input.databaseUrl && input.databaseUrl.trim() !== '')");
        expect(helperSource).toContain("APPROVED_INTEGRATION_HOSTS = new Set(['localhost', '127.0.0.1'])");
        expect(helperSource).toContain('INTEGRATION_TEST_PORT = 5434');
        expect(helperSource).toContain("INTEGRATION_TEST_DB_NAME = 'core_erp_integration_test'");

        // Preserves strict PG 16 and current_database() runtime guards
        expect(source).toContain('/PostgreSQL\\s+16\\b/i');
        expect(source).toContain('SELECT current_database() AS db_name;');

        // Asserts DATABASE_URL stays undefined rather than silently deleting it after Prisma init
        expect(source).not.toContain('delete process.env.DATABASE_URL');
        expect(source).toContain('expect(process.env.DATABASE_URL).toBeUndefined();');
      }
    );
  });

  describe('7. Unit-Test Prisma Execution Barrier & In-Memory CompanySetting Guard', () => {
    it('immediately blocks unmocked Prisma operations even after vi.restoreAllMocks() and records them for afterEach enforcement', async () => {
      vi.restoreAllMocks();
      delete process.env.COREERP_INTEGRATION_TEST_MODE;
      process.env.NODE_ENV = 'test';

      const startedAt = Date.now();
      await expect(
        prisma.companySetting.findUnique({
          where: { companyId_key: { companyId: 'comp-barrier-test', key: 'BANK_DETAILS_V1' } },
        })
      ).rejects.toThrow(/\[UNIT TEST DB ISOLATION ERROR\].*prisma\.companySetting\.findUnique/);
      const elapsedMs = Date.now() - startedAt;

      // Must fail immediately in-process without attempting TCP socket connect to PostgreSQL
      expect(elapsedMs).toBeLessThan(250);
      expect(getUnexpectedUnitDbCalls()).toContain('prisma.companySetting.findUnique()');

      // Drain recorded unexpected calls so this test's intentional probe does not trip afterEach
      const drained = consumeUnexpectedUnitDbCalls();
      expect(drained).toContain('prisma.companySetting.findUnique()');
      expect(getUnexpectedUnitDbCalls()).toEqual([]);

      // Baseline rolePermission offline stubs survive vi.restoreAllMocks() without triggering unexpected DB calls
      vi.restoreAllMocks();
      const rolePerm = await prisma.rolePermission.findUnique({
        where: {
          companyId_role_module_action: {
            companyId: 'comp-barrier-test',
            role: 'ADMIN',
            module: 'INVOICES',
            action: 'VIEW',
          },
        },
      });
      const rolePerms = await prisma.rolePermission.findMany({
        where: { companyId: 'comp-barrier-test' },
      });
      expect(rolePerm).toBeNull();
      expect(rolePerms).toEqual([]);
      expect(getUnexpectedUnitDbCalls()).toEqual([]);
    });

    it('supports in-memory companySetting findUnique, findMany, upsert, and deleteMany in installUnitPrismaGuard', async () => {
      const guard = installUnitPrismaGuard();
      try {
        await prisma.companySetting.upsert({
          where: { companyId_key: { companyId: 'comp-g1', key: 'KEY_A' } },
          create: { companyId: 'comp-g1', key: 'KEY_A', value: 'val-a' },
          update: { value: 'val-a' },
        });
        await prisma.companySetting.upsert({
          where: { companyId_key: { companyId: 'comp-g1', key: 'KEY_B' } },
          create: { companyId: 'comp-g1', key: 'KEY_B', value: 'val-b' },
          update: { value: 'val-b' },
        });
        await prisma.companySetting.upsert({
          where: { companyId_key: { companyId: 'comp-g2', key: 'KEY_A' } },
          create: { companyId: 'comp-g2', key: 'KEY_A', value: 'other-tenant' },
          update: { value: 'other-tenant' },
        });

        const single = await prisma.companySetting.findUnique({
          where: { companyId_key: { companyId: 'comp-g1', key: 'KEY_A' } },
        });
        expect(single?.value).toBe('val-a');

        const filtered = await prisma.companySetting.findMany({
          where: { companyId: 'comp-g1', key: { in: ['KEY_A', 'KEY_C'] } },
        });
        expect(filtered).toHaveLength(1);
        expect(filtered[0].key).toBe('KEY_A');

        const deleted = await prisma.companySetting.deleteMany({
          where: { companyId: 'comp-g1', key: 'KEY_A' },
        });
        expect(deleted.count).toBe(1);

        const remaining = await prisma.companySetting.findMany({
          where: { companyId: 'comp-g1' },
        });
        expect(remaining.map((r) => r.key)).toEqual(['KEY_B']);
        expect(guard.companySettingStore.size).toBe(2);
        expect(getUnexpectedUnitDbCalls()).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  describe('8. Cross-Platform Unit Test Runner & Integration-Mode Leakage Guard', () => {
    it('strips all case-insensitive COREERP_INTEGRATION_TEST_MODE and TEST_DATABASE_URL variants without mutating caller env or stripping DATABASE_URL', () => {
      const callerEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/bin',
        COREERP_INTEGRATION_TEST_MODE: 'true',
        coreerp_integration_test_mode: 'true',
        TEST_DATABASE_URL: validLocalhostUrl,
        test_database_url: validLoopbackUrl,
        DATABASE_URL: 'postgresql://user:pass@localhost:5433/core_erp_test',
        UNIT_TEST_DATABASE_URL: 'postgresql://user:pass@localhost:5433/core_erp_test',
        NODE_ENV: 'development',
      };

      const childEnv = buildUnitChildEnv(callerEnv);

      expect(childEnv.COREERP_INTEGRATION_TEST_MODE).toBeUndefined();
      expect(childEnv.coreerp_integration_test_mode).toBeUndefined();
      expect(childEnv.TEST_DATABASE_URL).toBeUndefined();
      expect(childEnv.test_database_url).toBeUndefined();
      expect(childEnv.NODE_ENV).toBe('test');
      expect(childEnv.DATABASE_URL).toBe('postgresql://user:pass@localhost:5433/core_erp_test');
      expect(childEnv.UNIT_TEST_DATABASE_URL).toBe('postgresql://user:pass@localhost:5433/core_erp_test');

      // Caller environment must remain untouched
      expect(callerEnv.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(callerEnv.TEST_DATABASE_URL).toBe(validLocalhostUrl);
      expect(callerEnv.NODE_ENV).toBe('development');
    });

    it('invokes process.execPath directly against the resolved Vitest CLI with default tests/unit or forwarded args and without shell: true', () => {
      const spawnCalls: Array<{
        cmd: string;
        args: string[];
        options: Record<string, unknown>;
      }> = [];
      const mockSpawn = ((cmd: string, args: string[], options: Record<string, unknown>) => {
        spawnCalls.push({ cmd, args, options });
        return { status: 0, signal: null, error: undefined };
      }) as any;

      const defaultExit = runUnitTests([], {
        env: {
          COREERP_INTEGRATION_TEST_MODE: 'true',
          TEST_DATABASE_URL: validLocalhostUrl,
          PATH: '/usr/bin',
        },
        spawnFn: mockSpawn,
        execPath: '/custom/node',
        vitestCliPath: '/repo/node_modules/vitest/vitest.mjs',
      });

      expect(defaultExit).toBe(0);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0].cmd).toBe('/custom/node');
      expect(spawnCalls[0].args).toEqual([
        '/repo/node_modules/vitest/vitest.mjs',
        'run',
        'tests/unit',
      ]);
      expect(spawnCalls[0].options.shell).toBeUndefined();
      const childEnv = spawnCalls[0].options.env as NodeJS.ProcessEnv;
      expect(childEnv.COREERP_INTEGRATION_TEST_MODE).toBeUndefined();
      expect(childEnv.TEST_DATABASE_URL).toBeUndefined();
      expect(childEnv.NODE_ENV).toBe('test');

      const targetedExit = runUnitTests(['tests/unit/auth-rbac-endpoints.test.ts', '--reporter=dot'], {
        env: { PATH: '/usr/bin' },
        spawnFn: mockSpawn,
        execPath: '/custom/node',
        vitestCliPath: '/repo/node_modules/vitest/vitest.mjs',
      });

      expect(targetedExit).toBe(0);
      expect(spawnCalls[1].args).toEqual([
        '/repo/node_modules/vitest/vitest.mjs',
        'run',
        'tests/unit/auth-rbac-endpoints.test.ts',
        '--reporter=dot',
      ]);

      const flagOnlyEqualsExit = runUnitTests(['--reporter=dot'], {
        env: { PATH: '/usr/bin' },
        spawnFn: mockSpawn,
        execPath: '/custom/node',
        vitestCliPath: '/repo/node_modules/vitest/vitest.mjs',
      });

      expect(flagOnlyEqualsExit).toBe(0);
      expect(spawnCalls[2].args).toEqual([
        '/repo/node_modules/vitest/vitest.mjs',
        'run',
        'tests/unit',
        '--reporter=dot',
      ]);

      const flagOnlySpaceExit = runUnitTests(['--reporter', 'dot', '-t', 'CSRF'], {
        env: { PATH: '/usr/bin' },
        spawnFn: mockSpawn,
        execPath: '/custom/node',
        vitestCliPath: '/repo/node_modules/vitest/vitest.mjs',
      });

      expect(flagOnlySpaceExit).toBe(0);
      expect(spawnCalls[3].args).toEqual([
        '/repo/node_modules/vitest/vitest.mjs',
        'run',
        'tests/unit',
        '--reporter',
        'dot',
        '-t',
        'CSRF',
      ]);
    });

    it('rejects direct Vitest execution of unit test files (POSIX and Windows paths) when COREERP_INTEGRATION_TEST_MODE=true, while allowing integration tests', () => {
      const integrationEnv: NodeJS.ProcessEnv = {
        COREERP_INTEGRATION_TEST_MODE: 'true',
      };

      expect(() =>
        assertUnitFileNotInIntegrationMode(
          '/app/tests/unit/employee-biometric-mapping.test.ts',
          integrationEnv
        )
      ).toThrow('[UNIT TEST DB SAFETY VIOLATION]');

      expect(() =>
        assertUnitFileNotInIntegrationMode(
          'C:\\CoreERP\\tests\\unit\\phase11c-part1-followup.test.ts',
          integrationEnv
        )
      ).toThrow('[UNIT TEST DB SAFETY VIOLATION]');

      expect(() =>
        assertUnitFileNotInIntegrationMode(
          '/app/tests/integration/phase11c-restore-pg.test.ts',
          integrationEnv
        )
      ).not.toThrow();

      expect(() =>
        assertUnitFileNotInIntegrationMode(
          'C:\\CoreERP\\tests\\unit\\employee-biometric-mapping.test.ts',
          { NODE_ENV: 'test' }
        )
      ).not.toThrow();
    });
  });

  describe('9. Permanent Integration Migration Lifecycle & No-Silent-Skip Safety (Phase 12B)', () => {
    const createSilentLogger = () => {
      const logs: string[] = [];
      return {
        logs,
        logger: {
          log: (m: string) => logs.push(m),
          warn: (m: string) => logs.push(m),
          error: (m: string) => logs.push(m),
        },
      };
    };

    it('dynamically discovers all repository migrations (including Phase 12B and any future migration directories) in chronological order without hardcoding', () => {
      const repoMigrations = getExpectedPrismaMigrations();
      expect(repoMigrations).toContain('20261226000000_phase12b_unified_in_app_notifications');
      expect([...repoMigrations].sort((a, b) => a.localeCompare(b))).toEqual(repoMigrations);

      // Simulate adding a future Phase 13 migration directory on disk — automatically discovered in order
      const tmpMigrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-future-mig-'));
      try {
        for (const dirName of [
          '20261011000000_init',
          '20261226000000_phase12b_unified_in_app_notifications',
          '20270115000000_phase13_future_feature',
        ]) {
          const full = path.join(tmpMigrationsDir, dirName);
          fs.mkdirSync(full, { recursive: true });
          fs.writeFileSync(path.join(full, 'migration.sql'), '-- additive sql\n', 'utf-8');
        }
        // Non-migration files (like migration_lock.toml) are ignored
        fs.writeFileSync(path.join(tmpMigrationsDir, 'migration_lock.toml'), 'provider = "postgresql"\n');

        const discovered = getExpectedPrismaMigrations(tmpMigrationsDir);
        expect(discovered).toEqual([
          '20261011000000_init',
          '20261226000000_phase12b_unified_in_app_notifications',
          '20270115000000_phase13_future_feature',
        ]);
      } finally {
        fs.rmSync(tmpMigrationsDir, { recursive: true, force: true });
      }
    });

    it('applies pending migrations in order on first run and does NOT reapply already-applied migrations on idempotent re-run', async () => {
      const expectedList = [
        '20261011000000_init',
        '20261226000000_phase12b_unified_in_app_notifications',
        '20270115000000_phase13_future_feature',
      ];
      const appliedInDb: Array<{
        migration_name: string;
        finished_at: string;
        rolled_back_at: null;
        applied_steps_count: number;
      }> = [
        {
          migration_name: '20261011000000_init',
          finished_at: '2026-10-11T00:00:00Z',
          rolled_back_at: null,
          applied_steps_count: 1,
        },
      ];
      const appliedOrder: string[] = [];

      const simulatedPrismaCommand = vi.fn(async (args: string[], env: Record<string, string>) => {
        // Must ONLY ever receive the validated integration URL as DATABASE_URL
        expect(env.DATABASE_URL).toBe(validLoopbackUrl);
        if (args[0] === 'migrate' && args[1] === 'deploy') {
          const alreadySet = new Set(appliedInDb.map((r) => r.migration_name));
          const pending = expectedList.filter((m) => !alreadySet.has(m));
          for (const m of pending) {
            appliedOrder.push(m);
            appliedInDb.push({
              migration_name: m,
              finished_at: new Date().toISOString(),
              rolled_back_at: null,
              applied_steps_count: 1,
            });
          }
          return {
            exitCode: 0,
            stdout:
              pending.length > 0
                ? `Applying ${pending.length} migrations: ${pending.join(', ')}`
                : 'No pending migrations to apply.',
            stderr: '',
          };
        }
        if (args[0] === 'migrate' && args[1] === 'status') {
          return { exitCode: 0, stdout: 'Database schema is up to date!', stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected prisma command' };
      });

      const verifyHistory = vi.fn(async (_url: string, expected: readonly string[]) =>
        validateAppliedMigrations(expected, appliedInDb)
      );

      const { logger } = createSilentLogger();

      // Run 1: applies the 2 pending migrations in chronological order without touching already-applied init
      const firstRun = await runIsolatedTargetMigration({
        target: 'integration',
        execute: true,
        env: {
          DATABASE_URL: 'postgresql://prod_user:ProdSecret99@prod.db.internal:5432/core_erp',
          TEST_DATABASE_URL: validLoopbackUrl,
        },
        logger,
        deps: {
          checkPortReachable: vi.fn().mockResolvedValue(true),
          getExpectedMigrations: () => expectedList,
          runPrismaCommand: simulatedPrismaCommand,
          verifyAppliedMigrationsHistory: verifyHistory,
        },
      });
      expect(firstRun.exitCode).toBe(0);
      expect(appliedOrder).toEqual([
        '20261226000000_phase12b_unified_in_app_notifications',
        '20270115000000_phase13_future_feature',
      ]);
      expect(appliedInDb.map((r) => r.migration_name)).toEqual(expectedList);

      // Run 2 (idempotent): already-applied migrations are NOT reapplied
      const secondRun = await runIsolatedTargetMigration({
        target: 'integration',
        execute: true,
        env: { TEST_DATABASE_URL: validLoopbackUrl },
        logger,
        deps: {
          checkPortReachable: vi.fn().mockResolvedValue(true),
          getExpectedMigrations: () => expectedList,
          runPrismaCommand: simulatedPrismaCommand,
          verifyAppliedMigrationsHistory: verifyHistory,
        },
      });
      expect(secondRun.exitCode).toBe(0);
      expect(appliedOrder).toEqual([
        '20261226000000_phase12b_unified_in_app_notifications',
        '20270115000000_phase13_future_feature',
      ]);
      expect(verifyHistory).toHaveBeenCalledTimes(2);
    });

    it('rejects wrong port, database, or host BEFORE connecting and never uses production DATABASE_URL for integration migrations', async () => {
      const checkPortReachable = vi.fn();
      const runPrismaCommand = vi.fn();
      const { logger } = createSilentLogger();

      // 1. Production DATABASE_URL present while TEST_DATABASE_URL is absent -> rejected before connecting
      const missingTestUrlRes = await runIsolatedTargetMigration({
        target: 'integration',
        execute: true,
        env: {
          DATABASE_URL: 'postgresql://prod:ProdSecret123@prod.db.internal:5432/core_erp',
        },
        logger,
        deps: { checkPortReachable, runPrismaCommand },
      });
      expect(missingTestUrlRes.exitCode).toBe(1);
      expect(missingTestUrlRes.error).toMatch(/TEST_DATABASE_URL is required/);

      // 2. Wrong port (5432 / 5433), wrong db (core_erp / core_erp_test), or remote host -> rejected before connecting
      for (const badUrl of [
        'postgresql://erp_user:pass@localhost:5432/core_erp_integration_test',
        'postgresql://erp_user:pass@localhost:5433/core_erp_integration_test',
        'postgresql://erp_user:pass@localhost:5434/core_erp',
        'postgresql://erp_user:pass@localhost:5434/core_erp_test',
        'postgresql://erp_user:pass@prod.db.internal:5434/core_erp_integration_test',
      ]) {
        const res = await runIsolatedTargetMigration({
          target: 'integration',
          execute: true,
          env: { TEST_DATABASE_URL: badUrl },
          logger,
          deps: { checkPortReachable, runPrismaCommand },
        });
        expect(res.exitCode).toBe(1);

        // Runner-level ensureIntegrationMigrationsApplied also rejects before spawning anything
        const mockSpawn = vi.fn();
        const runnerRes = ensureIntegrationMigrationsApplied({
          env: {
            DATABASE_URL: 'postgresql://prod:ProdSecret123@prod.db.internal:5432/core_erp',
            TEST_DATABASE_URL: badUrl,
          },
          spawnFn: mockSpawn,
          stderr: { write: () => true },
        });
        expect(runnerRes.status).toBe(1);
        expect(mockSpawn).not.toHaveBeenCalled();
      }

      expect(checkPortReachable).not.toHaveBeenCalled();
      expect(runPrismaCommand).not.toHaveBeenCalled();
    });

    it('fails closed on migration deploy failure, unreachable PG16, migration drift, or unfinished migration and stops integration tests before Prisma generate or Vitest', async () => {
      const { logger } = createSilentLogger();

      // 1. Existing migration drift reported by prisma migrate status (modified checksum / local mismatch) fails closed safely without leaking credentials
      const driftRes = await runIsolatedTargetMigration({
        target: 'integration',
        execute: true,
        env: { TEST_DATABASE_URL: validLoopbackUrl },
        logger,
        deps: {
          checkPortReachable: vi.fn().mockResolvedValue(true),
          runPrismaCommand: vi
            .fn()
            .mockResolvedValueOnce({ exitCode: 0, stdout: 'No pending migrations', stderr: '' })
            .mockResolvedValueOnce({
              exitCode: 0,
              stdout:
                'Database schema is up to date!\nThe migration 20261030000000_persistent_admin_notifications was modified after it was applied.',
              stderr: '',
            }),
        },
      });
      expect(driftRes.exitCode).toBe(1);
      expect(driftRes.error).toMatch(/was modified after it was applied/);
      expect(driftRes.error).not.toContain('SuperSecretIntegrationPass99!');

      // 2. Unfinished / failed migration or extra unexpected migration in _prisma_migrations fails closed
      const unfinishedRes = await runIsolatedTargetMigration({
        target: 'integration',
        execute: true,
        env: { TEST_DATABASE_URL: validLoopbackUrl },
        logger,
        deps: {
          checkPortReachable: vi.fn().mockResolvedValue(true),
          getExpectedMigrations: () => ['20261011000000_init', '20261226000000_phase12b_unified_in_app_notifications'],
          runPrismaCommand: vi
            .fn()
            .mockResolvedValueOnce({ exitCode: 0, stdout: 'No pending migrations', stderr: '' })
            .mockResolvedValueOnce({ exitCode: 0, stdout: 'Database schema is up to date!', stderr: '' }),
          verifyAppliedMigrationsHistory: async (_url, expected) =>
            validateAppliedMigrations(expected, [
              {
                migration_name: '20261011000000_init',
                finished_at: '2026-10-11T00:00:00Z',
                rolled_back_at: null,
              },
              {
                migration_name: '20261226000000_phase12b_unified_in_app_notifications',
                finished_at: null,
                rolled_back_at: null,
              },
            ]),
        },
      });
      expect(unfinishedRes.exitCode).toBe(1);
      expect(unfinishedRes.error).toMatch(/failed\/incomplete migrations.*20261226000000_phase12b/);

      // 3. In scripts/run-integration-tests.mjs, migration failure (exit 1) or unreachable PG16 (exit 2) stops BEFORE Prisma generate and Vitest
      for (const failureExitCode of [1, 2]) {
        const mockSpawn = vi.fn().mockReturnValue({
          status: failureExitCode,
          signal: null,
          error: undefined,
        });
        const stderrChunks: string[] = [];
        const code = runIntegrationTests(['tests/integration/phase12b-notifications-pg.test.ts'], {
          env: { TEST_DATABASE_URL: validLoopbackUrl },
          spawnFn: mockSpawn,
          execPath: '/custom/node',
          tsxCliPath: '/fake/tsx.mjs',
          vitestCliPath: '/fake/vitest.mjs',
          forcePrismaGenerate: true,
          stderr: {
            write: (chunk: string) => {
              stderrChunks.push(chunk);
              return true;
            },
          },
        });
        expect(code).toBe(failureExitCode);
        expect(mockSpawn).toHaveBeenCalledTimes(1);
        expect(stderrChunks.join('')).toMatch(/Refusing to run integration tests/);
      }
    });

    it('prevents skipped/unconnected database integration tests from silently passing and loads TEST_DATABASE_URL only from .env.integration-test (never .env)', () => {
      // 1. In explicit integration mode (COREERP_INTEGRATION_TEST_MODE=true), disconnected DB THROWS (fails closed)
      const skipSpy = vi.fn();
      expect(() =>
        assertIntegrationDbReady(
          { skip: skipSpy },
          {
            isDbConnected: false,
            blockedReason: 'PostgreSQL 16 unreachable on port 5434',
            env: { COREERP_INTEGRATION_TEST_MODE: 'true' },
          }
        )
      ).toThrow(/\[INTEGRATION DB SETUP FAILED\].*PostgreSQL 16 unreachable on port 5434/);
      expect(skipSpy).not.toHaveBeenCalled();

      // 2. Outside integration mode, disconnected DB calls ctx.skip(...) — NEVER silently passes
      assertIntegrationDbReady(
        { skip: skipSpy },
        {
          isDbConnected: false,
          blockedReason: 'Integration mode not enabled',
          env: { COREERP_INTEGRATION_TEST_MODE: undefined },
        }
      );
      expect(skipSpy).toHaveBeenCalledWith('[BLOCKED / NOT RUN] Integration mode not enabled');

      // 3. Phase 12B integration test uses assertIntegrationDbReady (never console.warn + bare return)
      const phase12bSource = fs.readFileSync(
        path.resolve(process.cwd(), 'tests/integration/phase12b-notifications-pg.test.ts'),
        'utf-8'
      );
      expect(phase12bSource).toContain('assertIntegrationDbReady(ctx,');
      expect(phase12bSource).toContain('getExpectedPrismaMigrations()');
      expect(phase12bSource).toContain('validateAppliedMigrations(expectedMigrations, appliedMigrations)');
      expect(phase12bSource).not.toMatch(/if\s*\(!isDbConnected[\s\S]{0,120}\breturn;/);

      // 4. Dedicated .env.integration-test lookup reads ONLY TEST_DATABASE_URL and NEVER .env / DATABASE_URL
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-env-int-'));
      try {
        fs.writeFileSync(
          path.join(tmpRoot, '.env'),
          'DATABASE_URL="postgresql://erp_user:dev@localhost:5432/core_erp"\nTEST_DATABASE_URL="postgresql://wrong:wrong@localhost:5434/core_erp_integration_test"\n',
          'utf-8'
        );
        expect(readIntegrationUrlFromDedicatedEnvFile(tmpRoot)).toBeUndefined();

        fs.writeFileSync(
          path.join(tmpRoot, '.env.integration-test'),
          `DATABASE_URL="postgresql://prod:secret@prod.db:5432/core_erp"\nTEST_DATABASE_URL="${validLocalhostUrl}"\n`,
          'utf-8'
        );
        expect(readIntegrationUrlFromDedicatedEnvFile(tmpRoot)).toBe(validLocalhostUrl);

        const { childEnv } = buildIntegrationChildEnv(
          { DATABASE_URL: 'postgresql://prod:secret@prod.db:5432/core_erp' },
          { projectRoot: tmpRoot }
        );
        expect(childEnv.TEST_DATABASE_URL).toBe(validLocalhostUrl);
        expect(childEnv.DATABASE_URL).toBeUndefined();
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('10. Stage 2.0C Integration Test Harness Hardening (Fail-Closed PG & Argument Forwarding)', () => {
    it('stage20c-restore-multi-branch-pg.test.ts uses fail-closed assertIntegrationDbReady + migration validation without bare return', () => {
      const stage20cSource = fs.readFileSync(
        path.resolve(process.cwd(), 'tests/integration/stage20c-restore-multi-branch-pg.test.ts'),
        'utf-8'
      );
      expect(stage20cSource).toContain('assertIntegrationDbReady(ctx,');
      expect(stage20cSource).toContain('getExpectedPrismaMigrations()');
      expect(stage20cSource).toContain('validateAppliedMigrations(expectedMigrations, appliedMigrations)');
      expect(stage20cSource).not.toMatch(/it\([\s\S]*?if\s*\(!isDbConnected[\s\S]{0,160}\breturn;/);

      // Integration mode ON + unreachable PG 5434 => must throw (fail closed), never skip
      const integrationSkipSpy = vi.fn();
      expect(() =>
        assertIntegrationDbReady(
          { skip: integrationSkipSpy },
          {
            isDbConnected: false,
            blockedReason:
              '[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at localhost:5434 (ECONNREFUSED).',
            env: { COREERP_INTEGRATION_TEST_MODE: 'true' },
          }
        )
      ).toThrow(/\[INTEGRATION DB SETUP FAILED\].*localhost:5434/);
      expect(integrationSkipSpy).not.toHaveBeenCalled();

      // Integration mode OFF => must call ctx.skip(...), never silently pass
      const nonIntegrationSkipSpy = vi.fn();
      assertIntegrationDbReady(
        { skip: nonIntegrationSkipSpy },
        {
          isDbConnected: false,
          blockedReason:
            '[BLOCKED / NOT RUN] Stage 2.0C Multi-Branch Restore PostgreSQL 16 integration test requires COREERP_INTEGRATION_TEST_MODE=true.',
          env: { COREERP_INTEGRATION_TEST_MODE: undefined },
        }
      );
      expect(nonIntegrationSkipSpy).toHaveBeenCalledTimes(1);
      expect(nonIntegrationSkipSpy).toHaveBeenCalledWith(
        expect.stringContaining('[BLOCKED / NOT RUN]')
      );
    });

    it('resolves zero-arg default to tests/integration while forwarding single and multiple explicit test files in exact order', () => {
      // Zero args & flag-only args default to tests/integration
      expect(resolveIntegrationVitestTargets([])).toEqual(['tests/integration']);
      expect(resolveIntegrationVitestTargets(['--reporter=dot'])).toEqual([
        'tests/integration',
        '--reporter=dot',
      ]);
      expect(resolveIntegrationVitestTargets(['-t', 'Scenario 1-7'])).toEqual([
        'tests/integration',
        '-t',
        'Scenario 1-7',
      ]);
      expect(resolveIntegrationVitestTargets(['--'])).toEqual(['tests/integration', '--']);

      // Single explicit file target
      expect(resolveIntegrationVitestTargets(['tests/integration/example.test.ts'])).toEqual([
        'tests/integration/example.test.ts',
      ]);

      // Multiple explicit file targets maintain exact order
      const multiTargets = [
        'tests/integration/phase1a-multi-branch-pg.test.ts',
        'tests/integration/phase11c-restore-pg.test.ts',
        'tests/integration/stage20c-restore-multi-branch-pg.test.ts',
      ];
      expect(resolveIntegrationVitestTargets(multiTargets)).toEqual(multiTargets);

      // Backward compatibility: leading tests/integration (POSIX or Windows) is stripped when explicit files also exist
      expect(
        resolveIntegrationVitestTargets([
          'tests/integration',
          'tests/integration/stage20c-restore-multi-branch-pg.test.ts',
        ])
      ).toEqual(['tests/integration/stage20c-restore-multi-branch-pg.test.ts']);
      expect(
        resolveIntegrationVitestTargets([
          'tests\\integration\\',
          'tests\\integration\\stage20c-restore-multi-branch-pg.test.ts',
        ])
      ).toEqual(['tests\\integration\\stage20c-restore-multi-branch-pg.test.ts']);
      expect(
        resolveIntegrationVitestTargets([
          '-t',
          'tests/integration',
          'tests/integration',
          'tests/integration/stage20c-restore-multi-branch-pg.test.ts',
        ])
      ).toEqual([
        '-t',
        'tests/integration',
        'tests/integration/stage20c-restore-multi-branch-pg.test.ts',
      ]);
    });

    it('runIntegrationTests forwards single file, multiple files, or default directory to Vitest while preserving all DB safety guards', () => {
      const prismaCli = resolvePrismaCliPath();
      const singleSpawns: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
      const singleCode = runIntegrationTests(['tests/integration/example.test.ts'], {
        env: {
          TEST_DATABASE_URL: validLocalhostUrl,
          DATABASE_URL: 'postgresql://prod_user:secret@localhost:5432/core_erp',
        },
        spawnFn: ((_cmd: string, args: string[], options: { env: Record<string, string | undefined> }) => {
          singleSpawns.push({ args, env: options.env });
          return { status: 0, signal: null, error: undefined };
        }) as any,
        tsxCliPath: '/fake/tsx.mjs',
        prismaCliPath: prismaCli,
        vitestCliPath: '/fake/vitest.mjs',
        stderr: { write: () => true },
      });
      expect(singleCode).toBe(0);
      expect(singleSpawns).toHaveLength(2); // migrate + vitest (when generated schema synced)
      expect(singleSpawns[1].args).toEqual([
        '/fake/vitest.mjs',
        'run',
        '--no-file-parallelism',
        'tests/integration/example.test.ts',
      ]);
      expect(singleSpawns[1].env.DATABASE_URL).toBeUndefined();
      expect(singleSpawns[1].env.TEST_DATABASE_URL).toBe(validLocalhostUrl);
      expect(singleSpawns[1].env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

      // Multi-file forwarding preserves exact order
      const multiFiles = [
        'tests/integration/phase1a-multi-branch-pg.test.ts',
        'tests/integration/stage20c-restore-multi-branch-pg.test.ts',
      ];
      const multiSpawns: string[][] = [];
      const multiCode = runIntegrationTests(multiFiles, {
        env: { TEST_DATABASE_URL: validLoopbackUrl },
        spawnFn: ((_cmd: string, args: string[]) => {
          multiSpawns.push(args);
          return { status: 0, signal: null, error: undefined };
        }) as any,
        tsxCliPath: '/fake/tsx.mjs',
        prismaCliPath: prismaCli,
        vitestCliPath: '/fake/vitest.mjs',
        stderr: { write: () => true },
      });
      expect(multiCode).toBe(0);
      expect(multiSpawns[1]).toEqual([
        '/fake/vitest.mjs',
        'run',
        '--no-file-parallelism',
        ...multiFiles,
      ]);

      // Zero-arg default runs tests/integration
      const defaultSpawns: string[][] = [];
      const defaultCode = runIntegrationTests([], {
        env: { TEST_DATABASE_URL: validLocalhostUrl },
        spawnFn: ((_cmd: string, args: string[]) => {
          defaultSpawns.push(args);
          return { status: 0, signal: null, error: undefined };
        }) as any,
        tsxCliPath: '/fake/tsx.mjs',
        prismaCliPath: prismaCli,
        vitestCliPath: '/fake/vitest.mjs',
        stderr: { write: () => true },
      });
      expect(defaultCode).toBe(0);
      expect(defaultSpawns[1]).toEqual([
        '/fake/vitest.mjs',
        'run',
        '--no-file-parallelism',
        'tests/integration',
      ]);

      // Unsafe DB URL rejection still triggers BEFORE spawning anything even with explicit file targets
      const blockedSpawn = vi.fn();
      const stderrChunks: string[] = [];
      const unsafeExit = runIntegrationTests(['tests/integration/stage20c-restore-multi-branch-pg.test.ts'], {
        env: {
          TEST_DATABASE_URL: 'postgresql://erp_user:dev@localhost:5432/core_erp',
        },
        spawnFn: blockedSpawn,
        vitestCliPath: '/fake/vitest.mjs',
        stderr: {
          write: (chunk: string) => {
            stderrChunks.push(chunk);
            return true;
          },
        },
      });
      expect(unsafeExit).toBe(1);
      expect(blockedSpawn).not.toHaveBeenCalled();
      expect(stderrChunks.join('')).toMatch(/\[INTEGRATION RUNNER SAFETY VIOLATION\]/);
    });
  });
});
