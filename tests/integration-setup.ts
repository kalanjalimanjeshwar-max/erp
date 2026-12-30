/**
 * Vitest Integration Project Pre-Setup (`tests/integration/**` ONLY)
 *
 * Runs strictly before `tests/setup.ts` ONLY for test files matched by the
 * `integration` project in `vitest.config.ts`. Unit tests (`tests/unit/**`)
 * never execute this file and remain 100% isolated from PostgreSQL 16 and
 * `.env.integration-test`.
 *
 * Responsibilities:
 * - Load `<projectRoot>/.env.integration-test` when present without overriding
 *   any explicitly supplied process environment variables.
 * - Enable `COREERP_INTEGRATION_TEST_MODE=true` for integration-test execution
 *   (unless explicitly overridden by the caller's environment).
 * - Never read `.env` or `prisma/.env`, never load `DATABASE_URL`, and never
 *   print or log database credentials.
 * - Fail closed in `tests/setup.ts` if `TEST_DATABASE_URL` is missing, invalid,
 *   or conflicts with an explicitly set `DATABASE_URL`.
 */

import { loadIntegrationTestEnv } from '../scripts/integration-env-loader.mjs';

export function bootstrapIntegrationVitestEnvironment(
  targetEnv: NodeJS.ProcessEnv = process.env,
  projectRoot: string = process.cwd()
) {
  return loadIntegrationTestEnv(targetEnv, {
    projectRoot,
    enableIntegrationMode: true,
  });
}

bootstrapIntegrationVitestEnvironment(process.env, process.cwd());
