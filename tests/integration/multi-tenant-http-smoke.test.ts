import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createApp } from '../../src/server/app.js';
import {
  getConfig,
  resetConfigForTesting,
  validateEnv,
} from '../../src/server/config/env.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { defaultAutoCheckoutScheduler } from '../../src/server/services/auto-checkout.scheduler.js';
import { defaultPayrollMonthEndScheduler } from '../../src/server/services/payroll-month-end.scheduler.js';
import {
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  IntegrationFixtureScope,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

/**
 * Multi-Tenant HTTP Smoke Test Suite (Suites A–F + Option 3A Read-Only Notification Check)
 *
 * Execution command (do NOT modify package.json):
 *   node scripts/run-integration-tests.mjs tests/integration/multi-tenant-http-smoke.test.ts
 *
 * Architecture & Safety Invariants:
 * 1. Runs via `scripts/run-integration-tests.mjs` + `tests/setup.ts` (`withBlockedRepoDotenv`).
 * 2. Mounts `createApp()` in-process on `http.createServer()` bound strictly to `127.0.0.1:3099`
 *    (never launches standalone `server.ts`, never starts Vite middleware).
 * 3. Enforces fail-closed environment, `DATABASE_URL` absence, strict `TEST_DATABASE_URL`
 *    (`localhost|127.0.0.1:5434/core_erp_integration_test`), ephemeral `SESSION_SECRET`,
 *    scheduler-disabled flags/states, and live PostgreSQL `current_database()` verification
 *    before seeding any fixture or binding port `3099`.
 * 4. Uses two isolated `IntegrationFixtureScope` instances (`scopeA`, `scopeB`) created strictly
 *    via `.create()` (never `.upsert()`), plus temporary `scopeC` inside `try/finally` exclusively
 *    for missing/invalid timezone cases (MT-LEAVE-05 / MT-LEAVE-06).
 * 5. Uses Option 3A only for persistent `Notification` / `NotificationUserState` verification
 *    (strictly tenant-scoped read-only queries; never invokes scheduler evaluation or ticks).
 * 6. Uses failure-safe teardown guaranteeing HTTP socket closure, independent tenant cleanup
 *    BEFORE `prisma.$disconnect()`, singleton resets, and in-memory credential clearing.
 */

const SMOKE_HOST = '127.0.0.1';
const SMOKE_PORT = 3099;
const SESSION_COOKIE_NAME = 'coreerp_session';

type ActorKey = 'adminA' | 'employeeA' | 'adminB' | 'employeeB' | 'logoutUserA';

interface SmokeHttpRequestOptions {
  method: 'GET' | 'POST';
  path: string;
  cookie?: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

interface SmokeHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  json: unknown;
}

interface SeededTenantFixtures {
  company: {
    id: string;
    code: string;
    name: string;
    timezone: string;
    currency: string;
  };
  admin: {
    id: string;
    email: string;
    fullName: string;
  };
  employeeUser: {
    id: string;
    email: string;
    fullName: string;
  };
  employee: {
    id: string;
    employeeCode: string;
    fullName: string;
    salarySentinel: string;
  };
  peerEmployee?: {
    id: string;
    employeeCode: string;
    fullName: string;
  };
  logoutUser?: {
    id: string;
    email: string;
    fullName: string;
  };
  period: {
    id: string;
    year: number;
    month: number;
    name: string;
  };
  auditMarker: string;
}

function getDatabaseUrlEnvKeys(): string[] {
  return Object.keys(process.env).filter((key) => /^database_url$/i.test(key));
}

function sanitizeErrorText(input: unknown, secrets: string[] = []): string {
  let text = input instanceof Error ? input.message : String(input ?? 'Unknown error');
  text = text.replace(/(postgresql|postgres):\/\/[^@\s]+@/gi, '$1://***:***@');
  text = text.replace(/coreerp_session=[^;\s]+/gi, 'coreerp_session=[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      text = text.split(secret).join('[REDACTED]');
    }
  }
  return text;
}

function extractCookieValue(
  setCookieHeader: string | string[] | undefined,
  cookieName: string
): string | null {
  if (!setCookieHeader) return null;
  const entries = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const entry of entries) {
    const firstSegment = entry.split(';')[0]?.trim();
    if (!firstSegment) continue;
    const eqIdx = firstSegment.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstSegment.slice(0, eqIdx).trim();
    const value = firstSegment.slice(eqIdx + 1).trim();
    if (name === cookieName && value.length > 0) {
      return value;
    }
  }
  return null;
}

function signTestJwt(
  payload: Record<string, unknown>,
  secret: string
): string {
  const encodedHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
    'base64url'
  );
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest('base64url');
  return `${encodedHeader}.${encodedPayload}.${signature}`;
}

function getUtcCurrentMonthBounds(referenceNow = new Date()): {
  year: number;
  month: number;
  startDate: Date;
  endDate: Date;
  todayUtcDate: Date;
  periodName: string;
} {
  const year = referenceNow.getUTCFullYear();
  const month = referenceNow.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(year, month - 1, lastDay, 0, 0, 0, 0));
  const todayUtcDate = new Date(
    Date.UTC(year, month - 1, referenceNow.getUTCDate(), 0, 0, 0, 0)
  );
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    year,
    month,
    startDate,
    endDate,
    todayUtcDate,
    periodName: `Smoke ${year}-${pad(month)}`,
  };
}

/**
 * Deterministic `node:http` client using `agent: false` so every request cleanly closes
 * its TCP socket on completion without relying on forbidden Fetch `Connection` headers.
 */
function sendSmokeHttpRequest(
  options: SmokeHttpRequestOptions,
  redactValues: string[] = []
): Promise<SmokeHttpResponse> {
  return new Promise<SmokeHttpResponse>((resolve, reject) => {
    const serializedBody =
      options.body !== undefined ? JSON.stringify(options.body) : undefined;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers || {}),
    };

    if (serializedBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serializedBody, 'utf8'));
    }

    if (options.cookie) {
      headers.Cookie = `${SESSION_COOKIE_NAME}=${options.cookie}`;
    } else if (options.bearerToken) {
      headers.Authorization = `Bearer ${options.bearerToken}`;
    }

    const req = http.request(
      {
        hostname: SMOKE_HOST,
        port: SMOKE_PORT,
        path: options.path,
        method: options.method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedJson: unknown = null;
          if (rawBody.trim().length > 0) {
            try {
              parsedJson = JSON.parse(rawBody);
            } catch {
              parsedJson = null;
            }
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            json: parsedJson,
          });
        });
        res.on('error', (err) => {
          reject(
            new Error(
              `HTTP response error on ${options.method} ${options.path}: ${sanitizeErrorText(
                err,
                redactValues
              )}`
            )
          );
        });
      }
    );

    req.setTimeout(10_000, () => {
      req.destroy(new Error(`HTTP request timeout on ${options.method} ${options.path}`));
    });

    req.on('error', (err) => {
      reject(
        new Error(
          `HTTP request error on ${options.method} ${options.path}: ${sanitizeErrorText(
            err,
            redactValues
          )}`
        )
      );
    });

    if (serializedBody !== undefined) {
      req.write(serializedBody);
    }
    req.end();
  });
}

const MANAGED_ENV_KEYS = [
  'SESSION_SECRET',
  'DISABLE_AUTO_CHECKOUT_SCHEDULER',
  'DISABLE_PAYROLL_MONTH_END_SCHEDULER',
] as const;

interface CapturedEnvEntry {
  existed: boolean;
  value: string | undefined;
}

async function closeHttpServerSafely(
  server: http.Server,
  activeSockets: Set<net.Socket>,
  graceMs = 2_000,
  hardTimeoutMs = 5_000,
  secretsToRedact: string[] = []
): Promise<string[]> {
  const shutdownErrors: string[] = [];
  let closeSettled = false;
  let closeError: unknown = null;

  // 1. Stop accepting new connections first; never reject so no unhandled rejection can occur.
  const closeSettledPromise = new Promise<void>((resolve) => {
    try {
      server.close((err) => {
        closeSettled = true;
        if (err) {
          closeError = err;
        }
        resolve();
      });
    } catch (syncErr) {
      closeSettled = true;
      closeError = syncErr;
      resolve();
    }
  });

  // 2. Stop idle keep-alive sockets after server.close() has stopped accepting new connections.
  try {
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  } catch (err) {
    shutdownErrors.push(
      `httpServer.closeIdleConnections: ${sanitizeErrorText(err, secretsToRedact)}`
    );
  }

  // 3. Wait for graceful shutdown up to graceMs.
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      closeSettledPromise,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, graceMs);
        graceTimer.unref?.();
      }),
    ]);
  } finally {
    if (graceTimer) {
      clearTimeout(graceTimer);
    }
  }

  // 4. Force-close remaining connections if server has not settled cleanly OR sockets remain
  //    (including when server.close() reported an error while sockets are still tracked).
  if (!closeSettled || closeError !== null || activeSockets.size > 0) {
    try {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch (err) {
      shutdownErrors.push(
        `httpServer.closeAllConnections: ${sanitizeErrorText(err, secretsToRedact)}`
      );
    }

    for (const socket of Array.from(activeSockets)) {
      try {
        if (!socket.destroyed) {
          socket.destroy();
        }
      } catch (err) {
        shutdownErrors.push(`socket.destroy: ${sanitizeErrorText(err, secretsToRedact)}`);
      }
    }
  }

  // 5. Complete hard-timeout wait without throwing or abandoning teardown.
  if (!closeSettled) {
    let hardTimedOut = false;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        closeSettledPromise,
        new Promise<void>((resolve) => {
          hardTimer = setTimeout(() => {
            hardTimedOut = true;
            resolve();
          }, hardTimeoutMs);
          hardTimer.unref?.();
        }),
      ]);
    } finally {
      if (hardTimer) {
        clearTimeout(hardTimer);
      }
    }

    if (hardTimedOut && !closeSettled) {
      for (const socket of Array.from(activeSockets)) {
        try {
          if (!socket.destroyed) {
            socket.destroy();
          }
        } catch (err) {
          shutdownErrors.push(
            `socket.destroy(post-timeout): ${sanitizeErrorText(err, secretsToRedact)}`
          );
        }
      }
      shutdownErrors.push(
        `httpServer.close: timed out after ${hardTimeoutMs}ms (${activeSockets.size} socket(s) remaining).`
      );
    }
  }

  if (closeError !== null) {
    shutdownErrors.push(`httpServer.close: ${sanitizeErrorText(closeError, secretsToRedact)}`);
  }

  // 6. Allow brief close-event propagation for forcibly destroyed sockets before reporting linger errors.
  if (activeSockets.size > 0) {
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const trackedForDrain = Array.from(activeSockets);
    let checkDone: (() => void) | null = null;
    try {
      await new Promise<void>((resolve) => {
        if (activeSockets.size === 0) {
          resolve();
          return;
        }
        checkDone = () => {
          if (activeSockets.size === 0) {
            resolve();
          }
        };
        for (const socket of trackedForDrain) {
          socket.once('close', checkDone);
        }
        drainTimer = setTimeout(resolve, 200);
        drainTimer.unref?.();
      });
    } finally {
      if (drainTimer) {
        clearTimeout(drainTimer);
      }
      if (checkDone) {
        for (const socket of trackedForDrain) {
          socket.off('close', checkDone);
        }
      }
    }

    if (activeSockets.size > 0) {
      shutdownErrors.push(
        `httpServer.close: ${activeSockets.size} lingering active socket(s) remained after forced destruction.`
      );
    }
  }

  return shutdownErrors;
}

describe('COREERP Multi-Tenant HTTP Smoke Test (PostgreSQL 16 Isolated + Option 3A)', () => {
  let blockedReason: string | null = null;
  let prismaClient: PrismaClient | null = null;
  let prismaDisconnected = false;
  let httpServer: http.Server | null = null;
  const activeSockets = new Set<net.Socket>();

  let scopeA: IntegrationFixtureScope | null = null;
  let scopeB: IntegrationFixtureScope | null = null;
  let scopeC: IntegrationFixtureScope | null = null;
  let scopeACleanupAttempted = false;
  let scopeBCleanupAttempted = false;
  let scopeCCleanupAttempted = false;
  const deferredTeardownErrors: string[] = [];

  const capturedEnvState = new Map<string, CapturedEnvEntry>();
  let envSnapshotCaptured = false;

  let tenantA: SeededTenantFixtures | null = null;
  let tenantB: SeededTenantFixtures | null = null;

  const actorCookieJar = new Map<ActorKey, string>();
  let ephemeralPassword = '';
  let ephemeralSessionSecret = '';
  let dummyRedactionPassword = '';
  let dummyRedactionToken = '';
  let dummyRedactionSecret = '';

  const monthWindow = getUtcCurrentMonthBounds();

  const captureManagedEnvState = (): void => {
    if (envSnapshotCaptured) {
      return;
    }
    for (const key of MANAGED_ENV_KEYS) {
      const hasOwn = Object.prototype.hasOwnProperty.call(process.env, key);
      const rawValue = hasOwn ? process.env[key] : undefined;
      capturedEnvState.set(key, {
        existed: hasOwn && rawValue !== undefined,
        value: rawValue,
      });
    }
    envSnapshotCaptured = true;
  };

  const restoreManagedEnvState = (): void => {
    if (!envSnapshotCaptured) {
      return;
    }
    for (const key of MANAGED_ENV_KEYS) {
      const prior = capturedEnvState.get(key);
      if (!prior || !prior.existed || prior.value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prior.value;
      }
    }
    capturedEnvState.clear();
    envSnapshotCaptured = false;
  };

  const getSecretsToRedact = (): string[] => {
    const priorSessionSecret = capturedEnvState.get('SESSION_SECRET')?.value ?? '';
    return [
      ephemeralPassword,
      ephemeralSessionSecret,
      priorSessionSecret,
      dummyRedactionPassword,
      dummyRedactionToken,
      dummyRedactionSecret,
      ...Array.from(actorCookieJar.values()),
    ].filter((v) => v.length > 0);
  };

  const assertNoLeakedSecretsOrStack = (rawBody: string): void => {
    expect(rawBody).not.toMatch(/(postgresql|postgres):\/\/[^@\s]+@/i);
    expect(rawBody).not.toMatch(/passwordHash/i);
    expect(rawBody).not.toMatch(/\bat\s+[A-Za-z0-9_$.]+\s+\([^)]+:\d+:\d+\)/);
    if (ephemeralPassword) {
      expect(rawBody).not.toContain(ephemeralPassword);
    }
    if (ephemeralSessionSecret) {
      expect(rawBody).not.toContain(ephemeralSessionSecret);
    }
    for (const cookieVal of actorCookieJar.values()) {
      expect(rawBody).not.toContain(cookieVal);
    }
  };

  async function loginActorIntoJar(
    actorKey: ActorKey,
    email: string,
    companyCode: string,
    password: string
  ): Promise<SmokeHttpResponse> {
    const res = await sendSmokeHttpRequest(
      {
        method: 'POST',
        path: '/api/auth/login',
        body: { email, password, companyCode },
      },
      getSecretsToRedact()
    );
    const cookieVal = extractCookieValue(res.headers['set-cookie'], SESSION_COOKIE_NAME);
    if (res.status === 200 && cookieVal) {
      actorCookieJar.set(actorKey, cookieVal);
    }
    return res;
  }

  async function ensureActorCookie(actorKey: ActorKey): Promise<string> {
    const existing = actorCookieJar.get(actorKey);
    if (existing) {
      return existing;
    }
    if (!tenantA || !tenantB) {
      throw new Error('Test fixtures are not initialized.');
    }

    const mapping: Record<ActorKey, { email: string; companyCode: string }> = {
      adminA: { email: tenantA.admin.email, companyCode: tenantA.company.code },
      employeeA: { email: tenantA.employeeUser.email, companyCode: tenantA.company.code },
      adminB: { email: tenantB.admin.email, companyCode: tenantB.company.code },
      employeeB: { email: tenantB.employeeUser.email, companyCode: tenantB.company.code },
      logoutUserA: {
        email: tenantA.logoutUser!.email,
        companyCode: tenantA.company.code,
      },
    };

    const creds = mapping[actorKey];
    const loginRes = await loginActorIntoJar(
      actorKey,
      creds.email,
      creds.companyCode,
      ephemeralPassword
    );
    if (loginRes.status !== 200) {
      throw new Error(`Failed to authenticate ${actorKey} (HTTP ${loginRes.status}).`);
    }
    const token = actorCookieJar.get(actorKey);
    if (!token) {
      throw new Error(`Missing ${SESSION_COOKIE_NAME} cookie after login for ${actorKey}.`);
    }
    return token;
  }

  /**
   * Failure-safe, idempotent teardown sequence:
   * 1. Stop accepting HTTP connections, close idle/remaining sockets, await close (collect errors without throwing).
   * 2. Merge any deferred cleanup errors (such as Scope C cleanup failures collected during test finally).
   * 3. Attempt cleanup of scopeC (if not yet attempted), scopeA, and scopeB independently BEFORE disconnecting Prisma.
   * 4. Guaranteed `finally` block disconnects Prisma, resets Prisma singleton, restores managed `process.env` keys,
   *    resets config singleton, and clears in-memory secrets/cookies.
   * 5. Report aggregated teardown errors ONLY after every cleanup, disconnect, restore, and reset step was attempted.
   */
  async function teardownSmokeHarness(): Promise<void> {
    const teardownErrors: string[] = [];
    const redact = getSecretsToRedact();

    if (httpServer) {
      const serverToClose = httpServer;
      httpServer = null;
      try {
        const shutdownErrors = await closeHttpServerSafely(
          serverToClose,
          activeSockets,
          2_000,
          5_000,
          redact
        );
        teardownErrors.push(...shutdownErrors);
      } catch (err) {
        teardownErrors.push(`httpServer.close: ${sanitizeErrorText(err, redact)}`);
      }
    }

    if (deferredTeardownErrors.length > 0) {
      teardownErrors.push(...deferredTeardownErrors.splice(0, deferredTeardownErrors.length));
    }

    try {
      if (prismaClient && !prismaDisconnected) {
        const cleanupTargets: Array<{
          label: 'scopeC' | 'scopeA' | 'scopeB';
          scope: IntegrationFixtureScope | null;
          alreadyAttempted: () => boolean;
          markAttempted: () => void;
        }> = [
          {
            label: 'scopeC',
            scope: scopeC,
            alreadyAttempted: () => scopeCCleanupAttempted,
            markAttempted: () => {
              scopeCCleanupAttempted = true;
            },
          },
          {
            label: 'scopeA',
            scope: scopeA,
            alreadyAttempted: () => scopeACleanupAttempted,
            markAttempted: () => {
              scopeACleanupAttempted = true;
            },
          },
          {
            label: 'scopeB',
            scope: scopeB,
            alreadyAttempted: () => scopeBCleanupAttempted,
            markAttempted: () => {
              scopeBCleanupAttempted = true;
            },
          },
        ];

        for (const target of cleanupTargets) {
          if (
            !target.scope ||
            target.alreadyAttempted() ||
            !target.scope.hasTrackedRecords()
          ) {
            continue;
          }
          target.markAttempted();
          try {
            const scopeErrors = await target.scope.cleanup(prismaClient, {
              returnErrors: true,
            });
            if (scopeErrors.length > 0) {
              teardownErrors.push(
                ...scopeErrors.map((msg) => sanitizeErrorText(msg, redact))
              );
            }
          } catch (err) {
            teardownErrors.push(`${target.label}.cleanup: ${sanitizeErrorText(err, redact)}`);
          }
        }
      }
    } finally {
      if (prismaClient && !prismaDisconnected) {
        const clientToDisconnect = prismaClient;
        prismaDisconnected = true;
        prismaClient = null;
        try {
          await clientToDisconnect.$disconnect();
        } catch (err) {
          teardownErrors.push(`prisma.$disconnect: ${sanitizeErrorText(err, redact)}`);
        }
      } else {
        prismaDisconnected = true;
        prismaClient = null;
      }

      try {
        resetPrismaClientForTesting();
      } catch (err) {
        teardownErrors.push(
          `resetPrismaClientForTesting: ${sanitizeErrorText(err, redact)}`
        );
      }

      try {
        restoreManagedEnvState();
      } catch (err) {
        teardownErrors.push(`restoreManagedEnvState: ${sanitizeErrorText(err, redact)}`);
      }

      try {
        resetConfigForTesting();
      } catch (err) {
        teardownErrors.push(`resetConfigForTesting: ${sanitizeErrorText(err, redact)}`);
      }

      actorCookieJar.clear();
      ephemeralPassword = '';
      ephemeralSessionSecret = '';
      dummyRedactionPassword = '';
      dummyRedactionToken = '';
      dummyRedactionSecret = '';
    }

    if (teardownErrors.length > 0) {
      throwIfCleanupErrors(teardownErrors, 'multi-tenant-http-smoke');
    }
  }

  beforeAll(async () => {
    // ------------------------------------------------------------------------
    // Gate 1–4: Environment, DATABASE_URL absence & strict TEST_DATABASE_URL
    // ------------------------------------------------------------------------
    const dbUrlKeysBefore = getDatabaseUrlEnvKeys();
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl:
        dbUrlKeysBefore.length > 0 ? process.env[dbUrlKeysBefore[0]] : undefined,
      suiteLabel: 'Multi-Tenant HTTP Smoke Test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }

    if (process.env.NODE_ENV !== 'test') {
      throw new Error(
        `[SECURITY FATAL] Multi-Tenant HTTP Smoke Test requires NODE_ENV=test (received "${process.env.NODE_ENV || ''}").`
      );
    }

    if (process.env.COREERP_INTEGRATION_TEST_MODE !== 'true') {
      throw new Error(
        '[SECURITY FATAL] COREERP_INTEGRATION_TEST_MODE must be strictly "true".'
      );
    }

    if (dbUrlKeysBefore.length > 0) {
      throw new Error(
        `[SECURITY FATAL] Case-insensitive DATABASE_URL variant(s) detected before startup: ${dbUrlKeysBefore.join(', ')}.`
      );
    }

    if (
      !['localhost', '127.0.0.1'].includes(target.host) ||
      target.port !== 5434 ||
      target.databaseName !== 'core_erp_integration_test'
    ) {
      throw new Error(
        '[SECURITY FATAL] TEST_DATABASE_URL does not match localhost/127.0.0.1:5434/core_erp_integration_test.'
      );
    }

    const dbPortReachable = await checkTcpPortReachable(target.host, target.port, 2_000);
    if (!dbPortReachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] Isolated PostgreSQL 16 at ${target.host}:${target.port}/${target.databaseName} is unreachable.`;
      return;
    }

    // ------------------------------------------------------------------------
    // Gate 5–6: Ephemeral SESSION_SECRET & scheduler-disabled assertions
    // ------------------------------------------------------------------------
    captureManagedEnvState();

    try {
      ephemeralSessionSecret = crypto.randomBytes(32).toString('hex');
      process.env.SESSION_SECRET = ephemeralSessionSecret;
      process.env.DISABLE_AUTO_CHECKOUT_SCHEDULER = 'true';
      process.env.DISABLE_PAYROLL_MONTH_END_SCHEDULER = 'true';

      resetConfigForTesting();
      const validatedConfig = validateEnv();
      if (validatedConfig.SESSION_SECRET !== ephemeralSessionSecret) {
        throw new Error(
          '[SECURITY FATAL] Ephemeral SESSION_SECRET failed to load into validated configuration.'
        );
      }
      if (getConfig().SESSION_SECRET !== ephemeralSessionSecret) {
        throw new Error(
          '[SECURITY FATAL] Cached configuration does not match ephemeral SESSION_SECRET.'
        );
      }
      if (
        process.env.DISABLE_AUTO_CHECKOUT_SCHEDULER !== 'true' ||
        process.env.DISABLE_PAYROLL_MONTH_END_SCHEDULER !== 'true'
      ) {
        throw new Error('[SECURITY FATAL] Both background scheduler disable flags must be true.');
      }
      if (
        defaultAutoCheckoutScheduler.isRunning() ||
        defaultPayrollMonthEndScheduler.isRunning()
      ) {
        throw new Error(
          '[SECURITY FATAL] Background schedulers must report isRunning() === false before smoke tests.'
        );
      }

      // ----------------------------------------------------------------------
      // Gate 7–8: Isolated Prisma init, post-init DATABASE_URL recheck & live DB identity
      // ----------------------------------------------------------------------
      prismaClient = configureIntegrationPrismaClient(target.cleanedUrl);
      prismaDisconnected = false;

      const dbUrlKeysAfter = getDatabaseUrlEnvKeys();
      if (dbUrlKeysAfter.length > 0) {
        throw new Error(
          `[SECURITY FATAL] DATABASE_URL variant(s) reappeared after Prisma initialization: ${dbUrlKeysAfter.join(', ')}.`
        );
      }

      const consistency = verifyDatabaseUrlConsistency(target.cleanedUrl, prismaClient);
      if (!consistency.consistent) {
        throw new Error(
          `[SECURITY FATAL] Prisma datasource URL mismatch: ${consistency.mismatches.join(', ')}.`
        );
      }

      const identityRows = await prismaClient.$queryRaw<
        Array<{ db: string; port: number | null }>
      >`SELECT current_database() AS db, inet_server_port()::int AS port`;
      const activeDbName = identityRows[0]?.db;
      if (activeDbName !== 'core_erp_integration_test') {
        throw new Error(
          `[SECURITY FATAL] Connected PostgreSQL database "${activeDbName || 'unknown'}" is not core_erp_integration_test.`
        );
      }

      // ----------------------------------------------------------------------
      // Seed Tenant A and Tenant B fixtures strictly via .create()
      // ----------------------------------------------------------------------
      ephemeralPassword = crypto.randomBytes(18).toString('base64url');
      const passwordHash = await bcrypt.hash(ephemeralPassword, 4);

      dummyRedactionPassword = `smoke-pwd-${crypto.randomBytes(8).toString('hex')}`;
      dummyRedactionToken = `smoke-tok-${crypto.randomBytes(8).toString('hex')}`;
      dummyRedactionSecret = `smoke-sec-${crypto.randomBytes(8).toString('hex')}`;

      scopeA = createIntegrationFixtureScope('SMKA', 'multi-tenant-smoke-tenant-a');
      scopeB = createIntegrationFixtureScope('SMKB', 'multi-tenant-smoke-tenant-b');
      scopeACleanupAttempted = false;
      scopeBCleanupAttempted = false;

      // --- Tenant A (UTC) ---
      const companyA = await scopeA.createCompany(prismaClient, {
        name: `Smoke Tenant A ${scopeA.tokens.runToken}`,
        currency: 'USD',
        timezone: 'UTC',
      });
      const adminA = await scopeA.createUser(prismaClient, {
        companyId: companyA.id,
        fullName: 'Smoke Admin A',
        role: 'ADMIN',
        tokenVersion: 1,
        passwordHash,
      });
      const employeeAUser = await scopeA.createUser(prismaClient, {
        companyId: companyA.id,
        fullName: 'Smoke Employee A',
        role: 'EMPLOYEE',
        tokenVersion: 1,
        passwordHash,
      });
      const logoutUserA = await scopeA.createUser(prismaClient, {
        companyId: companyA.id,
        fullName: 'Smoke Logout Admin A',
        role: 'ADMIN',
        tokenVersion: 1,
        passwordHash,
      });

      const employeeA = await prismaClient.employee.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          employeeCode: `EMPA-${scopeA.tokens.runToken.slice(0, 8).toUpperCase()}`,
          fullName: 'Smoke Employee A',
          email: employeeAUser.email,
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
          userId: employeeAUser.id,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
      });
      scopeA.trackEmployeeId(employeeA.id);

      const employeeA2 = await prismaClient.employee.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          employeeCode: `EMPA2-${scopeA.tokens.runToken.slice(0, 8).toUpperCase()}`,
          fullName: 'Smoke Peer Employee A2',
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
          dailyWorkingHours: null,
          shiftId: null,
          monthlyLeaveAllowance: 4,
        },
      });
      scopeA.trackEmployeeId(employeeA2.id);

      await prismaClient.salaryRevision.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          employeeId: employeeA.id,
          fixedSalary: 50000,
          effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
          revisionReason: 'Smoke test baseline A',
          createdByUserId: adminA.id,
        },
      });

      await prismaClient.attendance.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          employeeId: employeeA.id,
          workDate: monthWindow.todayUtcDate,
          checkIn: new Date(Date.now() - 60 * 60 * 1000),
          checkOut: null,
          status: 'PRESENT',
          hasIncompletePunch: true,
          punchPairsCount: 0,
          source: 'MANUAL',
        },
      });

      const periodA = await prismaClient.payrollPeriod.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          year: monthWindow.year,
          month: monthWindow.month,
          name: `${monthWindow.periodName} Tenant A`,
          startDate: monthWindow.startDate,
          endDate: monthWindow.endDate,
          status: 'DRAFT',
          createdByUserId: adminA.id,
        },
      });

      const auditMarkerA = `TENANT_A_MARKER_${scopeA.tokens.runToken}`;
      await AuditService.log({
        companyId: companyA.id,
        userId: adminA.id,
        action: 'SMOKE_TENANT_A_SEED',
        entity: 'SmokeTenantMarker',
        entityId: periodA.id,
        details: { marker: auditMarkerA },
      });

      await AuditService.log({
        companyId: companyA.id,
        userId: adminA.id,
        action: 'SMOKE_REDACTION_CHECK',
        entity: 'SmokeRedactionCheck',
        entityId: adminA.id,
        details: {
          password: dummyRedactionPassword,
          token: dummyRedactionToken,
          secret: dummyRedactionSecret,
          safeField: 'ok',
        },
      });

      tenantA = {
        company: {
          id: companyA.id,
          code: companyA.code,
          name: companyA.name,
          timezone: companyA.timezone,
          currency: companyA.currency,
        },
        admin: {
          id: adminA.id,
          email: adminA.email,
          fullName: adminA.fullName,
        },
        employeeUser: {
          id: employeeAUser.id,
          email: employeeAUser.email,
          fullName: employeeAUser.fullName,
        },
        employee: {
          id: employeeA.id,
          employeeCode: employeeA.employeeCode,
          fullName: employeeA.fullName,
          salarySentinel: '50000',
        },
        peerEmployee: {
          id: employeeA2.id,
          employeeCode: employeeA2.employeeCode,
          fullName: employeeA2.fullName,
        },
        logoutUser: {
          id: logoutUserA.id,
          email: logoutUserA.email,
          fullName: logoutUserA.fullName,
        },
        period: {
          id: periodA.id,
          year: periodA.year,
          month: periodA.month,
          name: periodA.name || `${monthWindow.periodName} Tenant A`,
        },
        auditMarker: auditMarkerA,
      };

      // --- Tenant B (Asia/Kolkata) ---
      const companyB = await scopeB.createCompany(prismaClient, {
        name: `Smoke Tenant B ${scopeB.tokens.runToken}`,
        currency: 'INR',
        timezone: 'Asia/Kolkata',
      });
      const adminB = await scopeB.createUser(prismaClient, {
        companyId: companyB.id,
        fullName: 'Smoke Admin B',
        role: 'ADMIN',
        tokenVersion: 1,
        passwordHash,
      });
      const employeeBUser = await scopeB.createUser(prismaClient, {
        companyId: companyB.id,
        fullName: 'Smoke Employee B',
        role: 'EMPLOYEE',
        tokenVersion: 1,
        passwordHash,
      });

      const employeeB = await prismaClient.employee.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyB.id,
          employeeCode: `EMPB-${scopeB.tokens.runToken.slice(0, 8).toUpperCase()}`,
          fullName: 'Smoke Employee B',
          email: employeeBUser.email,
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
          userId: employeeBUser.id,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
      });
      scopeB.trackEmployeeId(employeeB.id);

      await prismaClient.salaryRevision.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyB.id,
          employeeId: employeeB.id,
          fixedSalary: 99000,
          effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
          revisionReason: 'Smoke test baseline B',
          createdByUserId: adminB.id,
        },
      });

      await prismaClient.attendance.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyB.id,
          employeeId: employeeB.id,
          workDate: monthWindow.todayUtcDate,
          checkIn: new Date(Date.now() - 60 * 60 * 1000),
          checkOut: null,
          status: 'PRESENT',
          hasIncompletePunch: true,
          punchPairsCount: 0,
          source: 'MANUAL',
        },
      });

      const periodB = await prismaClient.payrollPeriod.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyB.id,
          year: monthWindow.year,
          month: monthWindow.month,
          name: `${monthWindow.periodName} Tenant B`,
          startDate: monthWindow.startDate,
          endDate: monthWindow.endDate,
          status: 'DRAFT',
          createdByUserId: adminB.id,
        },
      });

      const auditMarkerB = `TENANT_B_MARKER_${scopeB.tokens.runToken}`;
      await AuditService.log({
        companyId: companyB.id,
        userId: adminB.id,
        action: 'SMOKE_TENANT_B_SEED',
        entity: 'SmokeTenantMarker',
        entityId: periodB.id,
        details: { marker: auditMarkerB },
      });

      tenantB = {
        company: {
          id: companyB.id,
          code: companyB.code,
          name: companyB.name,
          timezone: companyB.timezone,
          currency: companyB.currency,
        },
        admin: {
          id: adminB.id,
          email: adminB.email,
          fullName: adminB.fullName,
        },
        employeeUser: {
          id: employeeBUser.id,
          email: employeeBUser.email,
          fullName: employeeBUser.fullName,
        },
        employee: {
          id: employeeB.id,
          employeeCode: employeeB.employeeCode,
          fullName: employeeB.fullName,
          salarySentinel: '99000',
        },
        period: {
          id: periodB.id,
          year: periodB.year,
          month: periodB.month,
          name: periodB.name || `${monthWindow.periodName} Tenant B`,
        },
        auditMarker: auditMarkerB,
      };

      // ----------------------------------------------------------------------
      // Mount in-process Express app strictly on 127.0.0.1:3099 (fail fast on EADDRINUSE)
      // ----------------------------------------------------------------------
      const app = createApp();
      const server = http.createServer(app);
      server.keepAliveTimeout = 5_000;
      server.headersTimeout = 6_000;

      server.on('connection', (socket: net.Socket) => {
        activeSockets.add(socket);
        socket.once('close', () => {
          activeSockets.delete(socket);
        });
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          if (err.code === 'EADDRINUSE') {
            reject(
              new Error(
                `[PORT CONFLICT] ${SMOKE_HOST}:${SMOKE_PORT} is already in use. Aborting safely without touching the existing listener.`
              )
            );
          } else {
            reject(err);
          }
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(SMOKE_PORT, SMOKE_HOST);
      });

      httpServer = server;

      // Confirm readiness endpoint returns 200 against the isolated DB
      const readyRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/ready' },
        getSecretsToRedact()
      );
      if (readyRes.status !== 200) {
        throw new Error(
          `Disposable server /api/ready returned HTTP ${readyRes.status} instead of 200.`
        );
      }
      assertNoLeakedSecretsOrStack(readyRes.rawBody);
    } catch (setupErr) {
      const setupRedact = getSecretsToRedact();
      let teardownNote = '';
      try {
        await teardownSmokeHarness();
      } catch (teardownErr) {
        teardownNote = ` | Teardown error: ${sanitizeErrorText(teardownErr, setupRedact)}`;
      }
      throw new Error(
        `Multi-Tenant HTTP Smoke setup failed: ${sanitizeErrorText(
          setupErr,
          setupRedact
        )}${teardownNote}`
      );
    }
  });

  afterAll(async () => {
    await teardownSmokeHarness();
  });

  // ==========================================================================
  // Preflight Verification
  // ==========================================================================
  describe('Preflight Environment, DB Target & Scheduler Gates', () => {
    it('confirms isolated environment, disabled schedulers, and /api/ready on 127.0.0.1:3099', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      expect(process.env.NODE_ENV).toBe('test');
      expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
      expect(getDatabaseUrlEnvKeys()).toEqual([]);
      expect(process.env.DISABLE_AUTO_CHECKOUT_SCHEDULER).toBe('true');
      expect(process.env.DISABLE_PAYROLL_MONTH_END_SCHEDULER).toBe('true');
      expect(defaultAutoCheckoutScheduler.isRunning()).toBe(false);
      expect(defaultPayrollMonthEndScheduler.isRunning()).toBe(false);

      const readyRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/ready' },
        getSecretsToRedact()
      );
      expect(readyRes.status).toBe(200);
      assertNoLeakedSecretsOrStack(readyRes.rawBody);
    });
  });

  // ==========================================================================
  // Suite A: Authentication & Session Lifecycle
  // ==========================================================================
  describe('Suite A: Authentication & Session Lifecycle', () => {
    it('MT-AUTH-01: rejects unauthenticated GET /api/auth/me with 401', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me' },
        getSecretsToRedact()
      );
      expect(res.status).toBe(401);
      const body = res.json as { error?: { code?: string }; user?: unknown };
      expect(body?.error?.code).toMatch(/UNAUTHENTICATED|SESSION_EXPIRED/);
      expect(body?.user).toBeUndefined();
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-AUTH-02: rejects malformed, wrong-signature, and expired Bearer tokens with 401', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const wrongSecret = crypto.randomBytes(32).toString('hex');
      const nowSec = Math.floor(Date.now() / 1000);

      const wrongSigToken = signTestJwt(
        {
          userId: tenantA!.admin.id,
          companyId: tenantA!.company.id,
          email: tenantA!.admin.email,
          role: 'ADMIN',
          tokenVersion: 1,
          exp: nowSec + 3600,
        },
        wrongSecret
      );

      const expiredToken = signTestJwt(
        {
          userId: tenantA!.admin.id,
          companyId: tenantA!.company.id,
          email: tenantA!.admin.email,
          role: 'ADMIN',
          tokenVersion: 1,
          exp: nowSec - 120,
        },
        ephemeralSessionSecret
      );

      const invalidTokens = [
        'not-a-valid-jwt',
        'header.only',
        wrongSigToken,
        expiredToken,
      ];

      for (const badToken of invalidTokens) {
        const res = await sendSmokeHttpRequest(
          { method: 'GET', path: '/api/auth/me', bearerToken: badToken },
          [...getSecretsToRedact(), wrongSecret, badToken]
        );
        expect(res.status).toBe(401);
        const body = res.json as { error?: { code?: string }; user?: unknown };
        expect(body?.error?.code).toMatch(/UNAUTHENTICATED|SESSION_EXPIRED/);
        expect(body?.user).toBeUndefined();
        expect(res.rawBody).not.toContain(tenantA!.company.id);
        expect(res.rawBody).not.toContain(tenantB!.company.id);
        assertNoLeakedSecretsOrStack(res.rawBody);
      }
    });

    it('MT-AUTH-03: authenticates Tenant A Admin and Tenant B Admin with isolated identity', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const loginA = await loginActorIntoJar(
        'adminA',
        tenantA!.admin.email,
        tenantA!.company.code,
        ephemeralPassword
      );
      expect(loginA.status).toBe(200);
      expect(actorCookieJar.has('adminA')).toBe(true);
      assertNoLeakedSecretsOrStack(loginA.rawBody);

      const meA = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: actorCookieJar.get('adminA') },
        getSecretsToRedact()
      );
      expect(meA.status).toBe(200);
      const userA = (meA.json as { user?: { id: string; role: string; companyId: string } })
        ?.user;
      expect(userA?.id).toBe(tenantA!.admin.id);
      expect(userA?.role).toBe('ADMIN');
      expect(userA?.companyId).toBe(tenantA!.company.id);
      expect(meA.rawBody).not.toContain(tenantB!.company.id);
      assertNoLeakedSecretsOrStack(meA.rawBody);

      const loginB = await loginActorIntoJar(
        'adminB',
        tenantB!.admin.email,
        tenantB!.company.code,
        ephemeralPassword
      );
      expect(loginB.status).toBe(200);
      expect(actorCookieJar.has('adminB')).toBe(true);
      assertNoLeakedSecretsOrStack(loginB.rawBody);

      const meB = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: actorCookieJar.get('adminB') },
        getSecretsToRedact()
      );
      expect(meB.status).toBe(200);
      const userB = (meB.json as { user?: { id: string; role: string; companyId: string } })
        ?.user;
      expect(userB?.id).toBe(tenantB!.admin.id);
      expect(userB?.role).toBe('ADMIN');
      expect(userB?.companyId).toBe(tenantB!.company.id);
      expect(meB.rawBody).not.toContain(tenantA!.company.id);
      assertNoLeakedSecretsOrStack(meB.rawBody);
    });

    it('MT-AUTH-04: authenticates Tenant A Employee and Tenant B Employee with isolated identity', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const loginEmpA = await loginActorIntoJar(
        'employeeA',
        tenantA!.employeeUser.email,
        tenantA!.company.code,
        ephemeralPassword
      );
      expect(loginEmpA.status).toBe(200);
      expect(actorCookieJar.has('employeeA')).toBe(true);
      assertNoLeakedSecretsOrStack(loginEmpA.rawBody);

      const meEmpA = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: actorCookieJar.get('employeeA') },
        getSecretsToRedact()
      );
      expect(meEmpA.status).toBe(200);
      const empA = (meEmpA.json as { user?: { id: string; role: string; companyId: string } })
        ?.user;
      expect(empA?.id).toBe(tenantA!.employeeUser.id);
      expect(empA?.role).toBe('EMPLOYEE');
      expect(empA?.companyId).toBe(tenantA!.company.id);
      expect(meEmpA.rawBody).not.toContain(tenantB!.company.id);
      assertNoLeakedSecretsOrStack(meEmpA.rawBody);

      const loginEmpB = await loginActorIntoJar(
        'employeeB',
        tenantB!.employeeUser.email,
        tenantB!.company.code,
        ephemeralPassword
      );
      expect(loginEmpB.status).toBe(200);
      expect(actorCookieJar.has('employeeB')).toBe(true);
      assertNoLeakedSecretsOrStack(loginEmpB.rawBody);

      const meEmpB = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: actorCookieJar.get('employeeB') },
        getSecretsToRedact()
      );
      expect(meEmpB.status).toBe(200);
      const empB = (meEmpB.json as { user?: { id: string; role: string; companyId: string } })
        ?.user;
      expect(empB?.id).toBe(tenantB!.employeeUser.id);
      expect(empB?.role).toBe('EMPLOYEE');
      expect(empB?.companyId).toBe(tenantB!.company.id);
      expect(meEmpB.rawBody).not.toContain(tenantA!.company.id);
      assertNoLeakedSecretsOrStack(meEmpB.rawBody);
    });

    it('MT-AUTH-05: POST /api/auth/logout increments tokenVersion and invalidates replayed cookie without impacting Tenant B', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const logoutCookie = await ensureActorCookie('logoutUserA');
      const adminBCookie = await ensureActorCookie('adminB');

      const logoutRes = await sendSmokeHttpRequest(
        {
          method: 'POST',
          path: '/api/auth/logout',
          cookie: logoutCookie,
          headers: {
            Origin: `http://${SMOKE_HOST}:${SMOKE_PORT}`,
            'X-Requested-With': 'CoreERP',
          },
        },
        getSecretsToRedact()
      );
      expect(logoutRes.status).toBe(200);
      assertNoLeakedSecretsOrStack(logoutRes.rawBody);

      // Replaying the revoked cookie must fail with 401
      const replayRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: logoutCookie },
        getSecretsToRedact()
      );
      expect(replayRes.status).toBe(401);
      assertNoLeakedSecretsOrStack(replayRes.rawBody);
      actorCookieJar.delete('logoutUserA');

      // Tenant B session remains unaffected
      const tenantBStillValid = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/auth/me', cookie: adminBCookie },
        getSecretsToRedact()
      );
      expect(tenantBStillValid.status).toBe(200);
    });
  });

  // ==========================================================================
  // Suite B: Payroll Scheduler Status Isolation (Unpopulated Telemetry Only)
  // ==========================================================================
  describe('Suite B: Payroll Scheduler Status Isolation (GET /api/payroll/scheduler/status)', () => {
    it('MT-SCHED-01: Admin A sees only Tenant A unpopulated scheduler status', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookie = await ensureActorCookie('adminA');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/scheduler/status', cookie },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const body = res.json as Record<string, unknown>;
      expect(body.scope).toBe('COMPANY');
      expect(body.companyId).toBe(tenantA!.company.id);
      expect(body.running).toBe(false);
      expect(body.shellStrategy).toBe('S-1');
      expect(body.lastCycleSummary).toBeNull();
      expect(body.lastError).toBeNull();
      expect('evaluatedCompanies' in body).toBe(false);
      expect(res.rawBody).not.toContain('evaluatedCompanies');
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      expect(res.rawBody).not.toContain(tenantA!.employee.salarySentinel);
      expect(res.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-SCHED-02: Admin B sees only Tenant B unpopulated scheduler status', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookie = await ensureActorCookie('adminB');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/scheduler/status', cookie },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const body = res.json as Record<string, unknown>;
      expect(body.scope).toBe('COMPANY');
      expect(body.companyId).toBe(tenantB!.company.id);
      expect(body.running).toBe(false);
      expect(body.shellStrategy).toBe('S-1');
      expect(body.lastCycleSummary).toBeNull();
      expect(body.lastError).toBeNull();
      expect('evaluatedCompanies' in body).toBe(false);
      expect(res.rawBody).not.toContain('evaluatedCompanies');
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-SCHED-03: Employee A and Employee B receive 403 FORBIDDEN on scheduler status', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      for (const actorKey of ['employeeA', 'employeeB'] as const) {
        const cookie = await ensureActorCookie(actorKey);
        const res = await sendSmokeHttpRequest(
          { method: 'GET', path: '/api/payroll/scheduler/status', cookie },
          getSecretsToRedact()
        );
        expect(res.status).toBe(403);
        const body = res.json as { error?: { code?: string }; scope?: unknown };
        expect(body?.error?.code).toBe('FORBIDDEN');
        expect(body?.scope).toBeUndefined();
        assertNoLeakedSecretsOrStack(res.rawBody);
      }
    });

    it('MT-SCHED-04: Unauthenticated request to scheduler status receives 401', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/scheduler/status' },
        getSecretsToRedact()
      );
      expect(res.status).toBe(401);
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });
  });

  // ==========================================================================
  // Suite C: Payroll Periods Isolation & RBAC
  // ==========================================================================
  describe('Suite C: Payroll Periods Isolation & RBAC (GET /api/payroll/periods, /:id)', () => {
    it('MT-PAY-01: Admin A lists only Tenant A periods and retrieves Tenant A period by ID', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookie = await ensureActorCookie('adminA');

      const listRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/periods', cookie },
        getSecretsToRedact()
      );
      expect(listRes.status).toBe(200);
      const periods = listRes.json as Array<{
        id: string;
        companyId: string;
        companyTimezone?: string | null;
      }>;
      expect(Array.isArray(periods)).toBe(true);
      expect(periods.some((p) => p.id === tenantA!.period.id)).toBe(true);
      for (const period of periods) {
        expect(period.companyId).toBe(tenantA!.company.id);
        expect(period.companyTimezone).toBe('UTC');
      }
      expect(listRes.rawBody).not.toContain(tenantB!.company.id);
      expect(listRes.rawBody).not.toContain(tenantB!.period.id);
      assertNoLeakedSecretsOrStack(listRes.rawBody);

      const detailRes = await sendSmokeHttpRequest(
        { method: 'GET', path: `/api/payroll/periods/${tenantA!.period.id}`, cookie },
        getSecretsToRedact()
      );
      expect(detailRes.status).toBe(200);
      const detail = detailRes.json as {
        id: string;
        companyId: string;
        companyTimezone?: string | null;
      };
      expect(detail.id).toBe(tenantA!.period.id);
      expect(detail.companyId).toBe(tenantA!.company.id);
      expect(detail.companyTimezone).toBe('UTC');
      assertNoLeakedSecretsOrStack(detailRes.rawBody);
    });

    it('MT-PAY-02: Admin B lists only Tenant B periods and retrieves Tenant B period by ID', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookie = await ensureActorCookie('adminB');

      const listRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/periods', cookie },
        getSecretsToRedact()
      );
      expect(listRes.status).toBe(200);
      const periods = listRes.json as Array<{
        id: string;
        companyId: string;
        companyTimezone?: string | null;
      }>;
      expect(Array.isArray(periods)).toBe(true);
      expect(periods.some((p) => p.id === tenantB!.period.id)).toBe(true);
      for (const period of periods) {
        expect(period.companyId).toBe(tenantB!.company.id);
        expect(period.companyTimezone).toBe('Asia/Kolkata');
      }
      expect(listRes.rawBody).not.toContain(tenantA!.company.id);
      expect(listRes.rawBody).not.toContain(tenantA!.period.id);
      assertNoLeakedSecretsOrStack(listRes.rawBody);

      const detailRes = await sendSmokeHttpRequest(
        { method: 'GET', path: `/api/payroll/periods/${tenantB!.period.id}`, cookie },
        getSecretsToRedact()
      );
      expect(detailRes.status).toBe(200);
      const detail = detailRes.json as {
        id: string;
        companyId: string;
        companyTimezone?: string | null;
      };
      expect(detail.id).toBe(tenantB!.period.id);
      expect(detail.companyId).toBe(tenantB!.company.id);
      expect(detail.companyTimezone).toBe('Asia/Kolkata');
      assertNoLeakedSecretsOrStack(detailRes.rawBody);
    });

    it('MT-PAY-03: rejects cross-tenant payroll period IDs (A→B and B→A) with 404 PAYROLL_PERIOD_NOT_FOUND', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const resAtoB = await sendSmokeHttpRequest(
        { method: 'GET', path: `/api/payroll/periods/${tenantB!.period.id}`, cookie: cookieA },
        getSecretsToRedact()
      );
      expect(resAtoB.status).toBe(404);
      expect((resAtoB.json as { error?: { code?: string } })?.error?.code).toBe(
        'PAYROLL_PERIOD_NOT_FOUND'
      );
      expect(resAtoB.rawBody).not.toContain(tenantB!.company.id);
      expect(resAtoB.rawBody).not.toContain(tenantB!.period.name);
      assertNoLeakedSecretsOrStack(resAtoB.rawBody);

      const cookieB = await ensureActorCookie('adminB');
      const resBtoA = await sendSmokeHttpRequest(
        { method: 'GET', path: `/api/payroll/periods/${tenantA!.period.id}`, cookie: cookieB },
        getSecretsToRedact()
      );
      expect(resBtoA.status).toBe(404);
      expect((resBtoA.json as { error?: { code?: string } })?.error?.code).toBe(
        'PAYROLL_PERIOD_NOT_FOUND'
      );
      expect(resBtoA.rawBody).not.toContain(tenantA!.company.id);
      expect(resBtoA.rawBody).not.toContain(tenantA!.period.name);
      assertNoLeakedSecretsOrStack(resBtoA.rawBody);
    });

    it('MT-PAY-04: blocks Employee A and Employee B from company payroll periods list and detail with 403', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const empChecks: Array<{ actorKey: ActorKey; periodId: string }> = [
        { actorKey: 'employeeA', periodId: tenantA!.period.id },
        { actorKey: 'employeeB', periodId: tenantB!.period.id },
      ];

      for (const { actorKey, periodId } of empChecks) {
        const cookie = await ensureActorCookie(actorKey);

        const listRes = await sendSmokeHttpRequest(
          { method: 'GET', path: '/api/payroll/periods', cookie },
          getSecretsToRedact()
        );
        expect(listRes.status).toBe(403);
        expect((listRes.json as { error?: { code?: string } })?.error?.code).toBe('FORBIDDEN');
        expect(listRes.rawBody).not.toContain('totalGross');
        assertNoLeakedSecretsOrStack(listRes.rawBody);

        const detailRes = await sendSmokeHttpRequest(
          { method: 'GET', path: `/api/payroll/periods/${periodId}`, cookie },
          getSecretsToRedact()
        );
        expect(detailRes.status).toBe(403);
        expect((detailRes.json as { error?: { code?: string } })?.error?.code).toBe(
          'FORBIDDEN'
        );
        expect(detailRes.rawBody).not.toContain('totalGross');
        assertNoLeakedSecretsOrStack(detailRes.rawBody);
      }
    });

    it('MT-PAY-05: rejects unauthenticated requests to payroll periods list and detail with 401', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const listRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/payroll/periods' },
        getSecretsToRedact()
      );
      expect(listRes.status).toBe(401);
      assertNoLeakedSecretsOrStack(listRes.rawBody);

      const detailRes = await sendSmokeHttpRequest(
        { method: 'GET', path: `/api/payroll/periods/${tenantA!.period.id}` },
        getSecretsToRedact()
      );
      expect(detailRes.status).toBe(401);
      assertNoLeakedSecretsOrStack(detailRes.rawBody);
    });
  });

  // ==========================================================================
  // Suite D: Leave Summary Isolation, RBAC & Timezone Enforcement
  // ==========================================================================
  describe('Suite D: Leave Summary Isolation, RBAC & Timezone Enforcement (GET /api/leave/summary)', () => {
    it('MT-LEAVE-01: Admin A & Admin B retrieve isolated own-tenant summaries with explicit provisional month metadata', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const resA = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?employeeId=${tenantA!.employee.id}&year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieA,
        },
        getSecretsToRedact()
      );
      expect(resA.status).toBe(200);
      const bodyA = resA.json as Record<string, unknown>;
      expect(bodyA.employeeId).toBe(tenantA!.employee.id);
      expect(bodyA.reconciliationStatus).toBe('PROVISIONAL');
      expect(bodyA.isProvisional).toBe(true);
      expect(bodyA.isMonthEnded).toBe(false);
      expect(bodyA.companyTimezone).toBe('UTC');
      expect(resA.rawBody).not.toContain(tenantB!.employee.id);
      expect(resA.rawBody).not.toContain(tenantB!.employee.fullName);
      expect(resA.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(resA.rawBody);

      const cookieB = await ensureActorCookie('adminB');
      const resB = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?employeeId=${tenantB!.employee.id}&year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieB,
        },
        getSecretsToRedact()
      );
      expect(resB.status).toBe(200);
      const bodyB = resB.json as Record<string, unknown>;
      expect(bodyB.employeeId).toBe(tenantB!.employee.id);
      expect(bodyB.reconciliationStatus).toBe('PROVISIONAL');
      expect(bodyB.isProvisional).toBe(true);
      expect(bodyB.isMonthEnded).toBe(false);
      expect(bodyB.companyTimezone).toBe('Asia/Kolkata');
      expect(resB.rawBody).not.toContain(tenantA!.employee.id);
      expect(resB.rawBody).not.toContain(tenantA!.employee.fullName);
      expect(resB.rawBody).not.toContain(tenantA!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(resB.rawBody);
    });

    it('MT-LEAVE-02: Employee A retrieves own leave summary without specifying employeeId', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieEmpA = await ensureActorCookie('employeeA');
      const res = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieEmpA,
        },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const body = res.json as Record<string, unknown>;
      expect(body.employeeId).toBe(tenantA!.employee.id);
      expect(body.companyTimezone).toBe('UTC');
      expect(res.rawBody).not.toContain(tenantB!.employee.id);
      expect(res.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-LEAVE-03: Employee A is forbidden (403) from requesting same-tenant peer employee summary', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieEmpA = await ensureActorCookie('employeeA');
      const res = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?employeeId=${tenantA!.peerEmployee!.id}&year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieEmpA,
        },
        getSecretsToRedact()
      );
      expect(res.status).toBe(403);
      expect((res.json as { error?: { code?: string } })?.error?.code).toBe('FORBIDDEN');
      expect(res.rawBody).not.toContain('monthlySalary');
      expect(res.rawBody).not.toContain('shortHoursDeduction');
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-LEAVE-04: rejects cross-tenant employeeId (Admin A -> 404 NOT_FOUND, Employee A -> 403 FORBIDDEN)', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieAdminA = await ensureActorCookie('adminA');
      const adminRes = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?employeeId=${tenantB!.employee.id}&year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieAdminA,
        },
        getSecretsToRedact()
      );
      expect(adminRes.status).toBe(404);
      expect((adminRes.json as { error?: { code?: string } })?.error?.code).toBe('NOT_FOUND');
      expect(adminRes.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      expect(adminRes.rawBody).not.toContain(tenantB!.employee.fullName);
      assertNoLeakedSecretsOrStack(adminRes.rawBody);

      const cookieEmpA = await ensureActorCookie('employeeA');
      const empRes = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/leave/summary?employeeId=${tenantB!.employee.id}&year=${monthWindow.year}&month=${monthWindow.month}`,
          cookie: cookieEmpA,
        },
        getSecretsToRedact()
      );
      expect(empRes.status).toBe(403);
      expect((empRes.json as { error?: { code?: string } })?.error?.code).toBe('FORBIDDEN');
      expect(empRes.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(empRes.rawBody);
    });

    it('MT-LEAVE-05 & MT-LEAVE-06: missing/invalid company timezone returns 400 when year/month omitted and fails closed to PROVISIONAL when explicit (scopeC)', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const localScopeC = createIntegrationFixtureScope('SMKC', 'multi-tenant-smoke-invalid-tz');
      scopeC = localScopeC;
      scopeCCleanupAttempted = false;
      let cookieC: string | null = null;
      let scopeCPassword = crypto.randomBytes(18).toString('base64url');

      try {
        const passwordHashC = await bcrypt.hash(scopeCPassword, 4);
        const companyC = await localScopeC.createCompany(prismaClient!, {
          name: `Smoke Missing TZ ${localScopeC.tokens.runToken}`,
          currency: 'USD',
          timezone: '',
        });
        const adminC = await localScopeC.createUser(prismaClient!, {
          companyId: companyC.id,
          fullName: 'Smoke Admin C',
          role: 'ADMIN',
          tokenVersion: 1,
          passwordHash: passwordHashC,
        });
        const employeeC = await prismaClient!.employee.create({
          data: {
            id: crypto.randomUUID(),
            companyId: companyC.id,
            employeeCode: `EMPC-${localScopeC.tokens.runToken.slice(0, 8).toUpperCase()}`,
            fullName: 'Smoke Employee C',
            dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
            status: 'ACTIVE',
            dailyWorkingHours: 8,
            monthlyLeaveAllowance: 4,
          },
        });
        localScopeC.trackEmployeeId(employeeC.id);

        const loginC = await sendSmokeHttpRequest(
          {
            method: 'POST',
            path: '/api/auth/login',
            body: {
              email: adminC.email,
              password: scopeCPassword,
              companyCode: companyC.code,
            },
          },
          [...getSecretsToRedact(), scopeCPassword]
        );
        expect(loginC.status).toBe(200);
        cookieC = extractCookieValue(loginC.headers['set-cookie'], SESSION_COOKIE_NAME);
        expect(cookieC).toBeTruthy();

        const redactC = [...getSecretsToRedact(), scopeCPassword, cookieC || ''];

        // MT-LEAVE-05 (blank timezone, year/month omitted -> 400 COMPANY_TIMEZONE_MISSING)
        const missingTzRes = await sendSmokeHttpRequest(
          {
            method: 'GET',
            path: `/api/leave/summary?employeeId=${employeeC.id}`,
            cookie: cookieC!,
          },
          redactC
        );
        expect(missingTzRes.status).toBe(400);
        expect((missingTzRes.json as { error?: { code?: string } })?.error?.code).toBe(
          'COMPANY_TIMEZONE_MISSING'
        );
        assertNoLeakedSecretsOrStack(missingTzRes.rawBody);

        // MT-LEAVE-06 (blank timezone, explicit historical year/month -> 200 fail-closed PROVISIONAL)
        const explicitBlankRes = await sendSmokeHttpRequest(
          {
            method: 'GET',
            path: `/api/leave/summary?employeeId=${employeeC.id}&year=2025&month=1`,
            cookie: cookieC!,
          },
          redactC
        );
        expect(explicitBlankRes.status).toBe(200);
        const explicitBlankBody = explicitBlankRes.json as Record<string, unknown>;
        expect(explicitBlankBody.reconciliationStatus).toBe('PROVISIONAL');
        expect(explicitBlankBody.isProvisional).toBe(true);
        expect(explicitBlankBody.isMonthEnded).toBe(false);
        expect(explicitBlankBody.companyTimezone).toBeNull();
        expect(explicitBlankBody.asOfDate).toBeNull();
        expect(explicitBlankRes.rawBody).not.toContain(tenantA!.employee.salarySentinel);
        expect(explicitBlankRes.rawBody).not.toContain(tenantB!.employee.salarySentinel);
        assertNoLeakedSecretsOrStack(explicitBlankRes.rawBody);

        // Update owned companyC to an invalid IANA string and verify COMPANY_TIMEZONE_INVALID
        await prismaClient!.company.update({
          where: { id: companyC.id },
          data: { timezone: 'Invalid/NonExistent_Zone' },
        });

        const invalidTzRes = await sendSmokeHttpRequest(
          {
            method: 'GET',
            path: `/api/leave/summary?employeeId=${employeeC.id}`,
            cookie: cookieC!,
          },
          redactC
        );
        expect(invalidTzRes.status).toBe(400);
        expect((invalidTzRes.json as { error?: { code?: string } })?.error?.code).toBe(
          'COMPANY_TIMEZONE_INVALID'
        );
        assertNoLeakedSecretsOrStack(invalidTzRes.rawBody);

        const explicitInvalidRes = await sendSmokeHttpRequest(
          {
            method: 'GET',
            path: `/api/leave/summary?employeeId=${employeeC.id}&year=2025&month=1`,
            cookie: cookieC!,
          },
          redactC
        );
        expect(explicitInvalidRes.status).toBe(200);
        const explicitInvalidBody = explicitInvalidRes.json as Record<string, unknown>;
        expect(explicitInvalidBody.reconciliationStatus).toBe('PROVISIONAL');
        expect(explicitInvalidBody.isProvisional).toBe(true);
        expect(explicitInvalidBody.isMonthEnded).toBe(false);
        expect(explicitInvalidBody.companyTimezone).toBeNull();
        expect(explicitInvalidBody.asOfDate).toBeNull();
        assertNoLeakedSecretsOrStack(explicitInvalidRes.rawBody);
      } finally {
        const scopeCRedact = [
          ...getSecretsToRedact(),
          scopeCPassword,
          ...(cookieC ? [cookieC] : []),
        ].filter((v) => v.length > 0);
        cookieC = null;
        scopeCPassword = '';

        if (
          prismaClient &&
          !prismaDisconnected &&
          !scopeCCleanupAttempted &&
          localScopeC.hasTrackedRecords()
        ) {
          scopeCCleanupAttempted = true;
          try {
            const scopeCErrors = await localScopeC.cleanup(prismaClient, {
              returnErrors: true,
            });
            if (scopeCErrors.length > 0) {
              deferredTeardownErrors.push(
                ...scopeCErrors.map(
                  (msg) => `scopeC.cleanup: ${sanitizeErrorText(msg, scopeCRedact)}`
                )
              );
            }
          } catch (err) {
            deferredTeardownErrors.push(
              `scopeC.cleanup: ${sanitizeErrorText(err, scopeCRedact)}`
            );
          }
        }
      }
    });
  });

  // ==========================================================================
  // Suite E: Audit Logs Isolation, RBAC & Sanitization
  // ==========================================================================
  describe('Suite E: Audit Logs Isolation, RBAC & Sanitization (GET /api/audit-logs)', () => {
    it('MT-AUDIT-01: Admin A sees only Tenant A audit logs', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/audit-logs?limit=50', cookie: cookieA },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const logs = res.json as Array<{
        companyId: string;
        details?: string | null;
        user?: Record<string, unknown> | null;
      }>;
      expect(Array.isArray(logs)).toBe(true);
      expect(logs.length).toBeGreaterThan(0);
      for (const row of logs) {
        expect(row.companyId).toBe(tenantA!.company.id);
        if (row.user) {
          expect('passwordHash' in row.user).toBe(false);
          expect('tokenVersion' in row.user).toBe(false);
        }
      }
      expect(res.rawBody).toContain(tenantA!.auditMarker);
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.auditMarker);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-AUDIT-02: Admin B sees only Tenant B audit logs', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieB = await ensureActorCookie('adminB');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/audit-logs?limit=50', cookie: cookieB },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const logs = res.json as Array<{
        companyId: string;
        user?: Record<string, unknown> | null;
      }>;
      expect(Array.isArray(logs)).toBe(true);
      expect(logs.length).toBeGreaterThan(0);
      for (const row of logs) {
        expect(row.companyId).toBe(tenantB!.company.id);
        if (row.user) {
          expect('passwordHash' in row.user).toBe(false);
          expect('tokenVersion' in row.user).toBe(false);
        }
      }
      expect(res.rawBody).toContain(tenantB!.auditMarker);
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      expect(res.rawBody).not.toContain(tenantA!.auditMarker);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-AUDIT-03: ignores cross-tenant companyId query parameter and stays strictly within Tenant A', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const res = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: `/api/audit-logs?companyId=${tenantB!.company.id}&limit=50`,
          cookie: cookieA,
        },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const logs = res.json as Array<{ companyId: string }>;
      expect(Array.isArray(logs)).toBe(true);
      for (const row of logs) {
        expect(row.companyId).toBe(tenantA!.company.id);
      }
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.auditMarker);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-AUDIT-04: returns redacted audit metadata without exposing passwords, tokens, or secrets', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const res = await sendSmokeHttpRequest(
        {
          method: 'GET',
          path: '/api/audit-logs?entity=SmokeRedactionCheck&limit=10',
          cookie: cookieA,
        },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const logs = res.json as Array<{ companyId: string; details?: string | null }>;
      expect(logs.length).toBeGreaterThanOrEqual(1);
      expect(logs[0].companyId).toBe(tenantA!.company.id);

      const parsedDetails = JSON.parse(logs[0].details || '{}') as Record<string, unknown>;
      expect(parsedDetails.password).toBe('[REDACTED]');
      expect(parsedDetails.token).toBe('[REDACTED]');
      expect(parsedDetails.secret).toBe('[REDACTED]');
      expect(parsedDetails.safeField).toBe('ok');

      expect(res.rawBody).not.toContain(dummyRedactionPassword);
      expect(res.rawBody).not.toContain(dummyRedactionToken);
      expect(res.rawBody).not.toContain(dummyRedactionSecret);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-AUDIT-05: returns 403 for Employee A & B and 401 for unauthenticated requests', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      for (const actorKey of ['employeeA', 'employeeB'] as const) {
        const cookie = await ensureActorCookie(actorKey);
        const res = await sendSmokeHttpRequest(
          { method: 'GET', path: '/api/audit-logs', cookie },
          getSecretsToRedact()
        );
        expect(res.status).toBe(403);
        expect(res.rawBody).not.toContain(tenantA!.auditMarker);
        expect(res.rawBody).not.toContain(tenantB!.auditMarker);
        assertNoLeakedSecretsOrStack(res.rawBody);
      }

      const anonRes = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/audit-logs' },
        getSecretsToRedact()
      );
      expect(anonRes.status).toBe(401);
      assertNoLeakedSecretsOrStack(anonRes.rawBody);
    });
  });

  // ==========================================================================
  // Suite F: Attendance Admin Notifications Isolation & RBAC
  // ==========================================================================
  describe('Suite F: Attendance Admin Notifications Isolation & RBAC (GET /api/attendance/admin-notifications)', () => {
    it('MT-ATTN-01: Admin A sees only Tenant A attendance notifications', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieA = await ensureActorCookie('adminA');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/attendance/admin-notifications', cookie: cookieA },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const body = res.json as {
        items: Array<{ companyId: string; employeeId?: string }>;
        total: number;
      };
      expect(Array.isArray(body.items)).toBe(true);
      expect(body.total).toBe(body.items.length);
      expect(body.total).toBeGreaterThanOrEqual(1);
      for (const item of body.items) {
        expect(item.companyId).toBe(tenantA!.company.id);
      }
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.employee.id);
      expect(res.rawBody).not.toContain(tenantB!.employee.fullName);
      expect(res.rawBody).not.toContain(tenantB!.employee.employeeCode);
      expect(res.rawBody).not.toContain(tenantA!.employee.salarySentinel);
      expect(res.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-ATTN-02: Admin B sees only Tenant B attendance notifications', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const cookieB = await ensureActorCookie('adminB');
      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/attendance/admin-notifications', cookie: cookieB },
        getSecretsToRedact()
      );
      expect(res.status).toBe(200);
      const body = res.json as {
        items: Array<{ companyId: string; employeeId?: string }>;
        total: number;
      };
      expect(Array.isArray(body.items)).toBe(true);
      expect(body.total).toBe(body.items.length);
      expect(body.total).toBeGreaterThanOrEqual(1);
      for (const item of body.items) {
        expect(item.companyId).toBe(tenantB!.company.id);
      }
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      expect(res.rawBody).not.toContain(tenantA!.employee.id);
      expect(res.rawBody).not.toContain(tenantA!.employee.fullName);
      expect(res.rawBody).not.toContain(tenantA!.employee.employeeCode);
      expect(res.rawBody).not.toContain(tenantA!.employee.salarySentinel);
      expect(res.rawBody).not.toContain(tenantB!.employee.salarySentinel);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });

    it('MT-ATTN-03: Employee A and Employee B receive 403 on attendance admin notifications', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      for (const actorKey of ['employeeA', 'employeeB'] as const) {
        const cookie = await ensureActorCookie(actorKey);
        const res = await sendSmokeHttpRequest(
          { method: 'GET', path: '/api/attendance/admin-notifications', cookie },
          getSecretsToRedact()
        );
        expect(res.status).toBe(403);
        const body = res.json as { items?: unknown };
        expect(body?.items).toBeUndefined();
        expect(res.rawBody).not.toContain(tenantA!.employee.employeeCode);
        expect(res.rawBody).not.toContain(tenantB!.employee.employeeCode);
        assertNoLeakedSecretsOrStack(res.rawBody);
      }
    });

    it('MT-ATTN-04: Unauthenticated request to attendance admin notifications receives 401', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      const res = await sendSmokeHttpRequest(
        { method: 'GET', path: '/api/attendance/admin-notifications' },
        getSecretsToRedact()
      );
      expect(res.status).toBe(401);
      expect(res.rawBody).not.toContain(tenantA!.company.id);
      expect(res.rawBody).not.toContain(tenantB!.company.id);
      assertNoLeakedSecretsOrStack(res.rawBody);
    });
  });

  // ==========================================================================
  // Suite G: Persistent Notification Verification — Option 3A ONLY
  // ==========================================================================
  describe('Suite G: Persistent Notification Table Read-Only Verification (Option 3A Only)', () => {
    it('MT-NOTIF-3A-01: verifies zero unintended Notification and NotificationUserState mutations for test tenants via strictly tenant-scoped read-only queries', async (ctx) => {
      if (blockedReason) {
        ctx.skip(blockedReason);
        return;
      }

      // Confirm both schedulers remained stopped throughout the entire smoke suite
      expect(defaultAutoCheckoutScheduler.isRunning()).toBe(false);
      expect(defaultPayrollMonthEndScheduler.isRunning()).toBe(false);

      const scopedCompanyIds = [tenantA!.company.id, tenantB!.company.id];

      // Strictly tenant-scoped read-only queries (zero unscoped scans, zero writes)
      const notificationRows = await prismaClient!.notification.findMany({
        where: { companyId: { in: scopedCompanyIds } },
        select: {
          id: true,
          companyId: true,
          employeeId: true,
          title: true,
          message: true,
          metadata: true,
        },
      });

      const userStateRows = await prismaClient!.notificationUserState.findMany({
        where: { companyId: { in: scopedCompanyIds } },
        select: {
          id: true,
          companyId: true,
          notificationId: true,
          userId: true,
        },
      });

      // Option 3A: Pure HTTP smoke tests with schedulers disabled produce zero persistent notification writes
      expect(notificationRows).toEqual([]);
      expect(userStateRows).toEqual([]);

      // Defensive isolation & sensitive-data invariants if any row were ever returned
      const tenantAEmployees = new Set([tenantA!.employee.id, tenantA!.peerEmployee!.id]);
      const tenantBEmployees = new Set([tenantB!.employee.id]);
      for (const row of notificationRows) {
        expect(scopedCompanyIds).toContain(row.companyId);
        const otherCompanyId =
          row.companyId === tenantA!.company.id
            ? tenantB!.company.id
            : tenantA!.company.id;
        if (row.employeeId) {
          if (row.companyId === tenantA!.company.id) {
            expect(tenantAEmployees.has(row.employeeId)).toBe(true);
            expect(tenantBEmployees.has(row.employeeId)).toBe(false);
          } else {
            expect(tenantBEmployees.has(row.employeeId)).toBe(true);
            expect(tenantAEmployees.has(row.employeeId)).toBe(false);
          }
        }
        const serialized = JSON.stringify({
          title: row.title,
          message: row.message,
          metadata: row.metadata,
        });
        expect(serialized).not.toContain(otherCompanyId);
        expect(serialized).not.toContain(tenantA!.employee.salarySentinel);
        expect(serialized).not.toContain(tenantB!.employee.salarySentinel);
        assertNoLeakedSecretsOrStack(serialized);
      }
    });
  });
});
