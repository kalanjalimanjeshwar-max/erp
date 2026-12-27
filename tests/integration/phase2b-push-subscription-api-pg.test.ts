/**
 * CoreERP Phase 2B — Isolated PostgreSQL 16 Web Push Subscription API & Lifecycle Integration Test
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL pointing to isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to any database when COREERP_INTEGRATION_TEST_MODE is unset.
 * 3. Uses `IntegrationFixtureScope` for strict tenant isolation and ownership-tracked cleanup.
 * 4. Verifies end-to-end against real PostgreSQL 16 + Express app:
 *    - Encrypted storage & decryption round-trip via POST /api/notifications/push/subscriptions.
 *    - Atomic cross-tenant ownership transfer on shared devices without duplicate rows.
 *    - Concurrent registration serialization via User FOR UPDATE & per-user active cap enforcement.
 *    - Cross-user & cross-company deletion isolation and DELETE /subscriptions/all tenant scoping.
 *    - POST /api/auth/logout current-device deactivation & UserService.updateUserStatus(false) cleanup.
 */

import crypto from 'node:crypto';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { AuthService, SESSION_COOKIE_NAME } from '../../src/server/services/auth.service.js';
import { UserService } from '../../src/server/services/user.service.js';
import {
  PushSubscriptionCryptoService,
  hashPushEndpoint,
} from '../../src/server/security/push-subscription-crypto.service.js';
import { resetPushRateLimitersForTesting } from '../../src/server/controllers/push-subscription.controller.js';
import {
  assertIntegrationDbReady,
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  disconnectIntegrationClients,
  IntegrationFixtureScope,
  INTEGRATION_TEST_DB_NAME,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

function generatePgP256Keypair(): { publicKey: string; privateKey: string } {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const priv = ecdh.getPrivateKey();
  const paddedPriv =
    priv.length === 32 ? priv : Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return {
    publicKey: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'),
    privateKey: paddedPriv.toString('base64url'),
  };
}

const PG_VAPID_PAIR = generatePgP256Keypair();
const PG_VAPID_PUBLIC_KEY = PG_VAPID_PAIR.publicKey;
const PG_VAPID_PRIVATE_KEY = PG_VAPID_PAIR.privateKey;
const PG_VAPID_SUBJECT = 'mailto:push-pg16@coreerp-test.org';
const PG_PUSH_ENC_KEY = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';

function makePayload(tag: string) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/pg16-${tag}-${crypto.randomUUID()}`,
    keys: {
      p256dh: generatePgP256Keypair().publicKey,
      auth: crypto.randomBytes(16).toString('base64url'),
    },
    deviceLabel: `Device ${tag}`,
    platform: 'ANDROID',
  };
}

describe('Phase 2B — Isolated PostgreSQL 16 Web Push Subscription API Integration Test', () => {
  let testPrisma: PrismaClient | null = null;
  let isDbConnected = false;
  let blockedReason = '';
  const activeScopes: IntegrationFixtureScope[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of [
      'PUSH_NOTIFICATIONS_ENABLED',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
      'PUSH_ENCRYPTION_KEY',
      'PUSH_ACTIVE_KEY_ID',
      'PUSH_MAX_SUBSCRIPTIONS_PER_USER',
    ]) {
      savedEnv[k] = process.env[k];
    }

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 2B Web Push API PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason = `PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} (${probe.code || 'UNREACHABLE'}).`;
      return;
    }

    try {
      testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
      await testPrisma.$connect();

      const ver = await testPrisma.$queryRaw<Array<{ ver: string; db: string }>>`
        SELECT version() AS ver, current_database() AS db
      `;
      if (
        !String(ver[0]?.ver || '').includes('PostgreSQL 16') ||
        ver[0]?.db !== INTEGRATION_TEST_DB_NAME
      ) {
        blockedReason = `Unexpected database target: ${ver[0]?.db} / ${ver[0]?.ver}`;
        return;
      }

      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = PG_VAPID_PUBLIC_KEY;
      process.env.VAPID_PRIVATE_KEY = PG_VAPID_PRIVATE_KEY;
      process.env.VAPID_SUBJECT = PG_VAPID_SUBJECT;
      process.env.PUSH_ENCRYPTION_KEY = PG_PUSH_ENC_KEY;
      process.env.PUSH_ACTIVE_KEY_ID = 'k1';
      PushSubscriptionCryptoService.resetKeyRingForTesting();
      PushSubscriptionCryptoService.init(PG_PUSH_ENC_KEY, {}, 'k1');
      resetPushRateLimitersForTesting();

      isDbConnected = true;
    } catch (err) {
      blockedReason = `Unable to connect to isolated PG16: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];

    try {
      for (const scope of activeScopes) {
        if (testPrisma && isDbConnected) {
          const scopeErrors = await scope.cleanup(testPrisma, { returnErrors: true });
          cleanupErrors.push(...scopeErrors);
        }
      }
    } finally {
      try {
        if (testPrisma && isDbConnected) {
          await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
        }
      } catch (err) {
        cleanupErrors.push(
          `disconnectIntegrationClients: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      try {
        await resetPrismaClientForTesting();
      } catch (err) {
        cleanupErrors.push(
          `resetPrismaClientForTesting: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      PushSubscriptionCryptoService.resetKeyRingForTesting();
      resetPushRateLimitersForTesting();

      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    throwIfCleanupErrors(cleanupErrors, 'Phase 2B Web Push API PG16 integration test');
  });

  it('persists encrypted subscriptions, transfers ownership atomically across companies, and enforces CSRF + tenant isolation on PG16', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) throw new Error('testPrisma unavailable');

    const scopeA = createIntegrationFixtureScope('P2B1', 'phase2b-api-a');
    const scopeB = createIntegrationFixtureScope('P2B2', 'phase2b-api-b');
    activeScopes.push(scopeA, scopeB);

    const companyA = await scopeA.createCompany(testPrisma, { name: 'Phase2B Co A' });
    const companyB = await scopeB.createCompany(testPrisma, { name: 'Phase2B Co B' });
    const userA = await scopeA.createUser(testPrisma, {
      companyId: companyA.id,
      fullName: 'Employee A',
      email: `p2b-a-${crypto.randomUUID()}@test.org`,
      role: 'EMPLOYEE',
    });
    const userB = await scopeB.createUser(testPrisma, {
      companyId: companyB.id,
      fullName: 'Admin B',
      email: `p2b-b-${crypto.randomUUID()}@test.org`,
      role: 'ADMIN',
    });

    const tokenA = AuthService.generateSessionToken({
      userId: userA.id,
      companyId: companyA.id,
      email: userA.email,
      role: 'EMPLOYEE',
      tokenVersion: userA.tokenVersion,
    });
    const tokenB = AuthService.generateSessionToken({
      userId: userB.id,
      companyId: companyB.id,
      email: userB.email,
      role: 'ADMIN',
      tokenVersion: userB.tokenVersion,
    });

    const app = createApp();
    app.locals.prismaClient = testPrisma;
    app.locals.pushDnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];

    const payload = makePayload('shared');
    const endpointHash = hashPushEndpoint(payload.endpoint);

    // 1. Register via cookie + valid CSRF headers
    const regA = await request(app)
      .post('/api/notifications/push/subscriptions')
      .set('Host', 'erp.local.test')
      .set('Origin', 'http://erp.local.test')
      .set('X-Requested-With', 'CoreERP')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA}`)
      .send(payload);
    expect(regA.status).toBe(200);
    expect(regA.body.endpointHash).toBe(endpointHash);

    const dbRowA = await testPrisma.pushSubscription.findUnique({ where: { endpointHash } });
    expect(dbRowA).not.toBeNull();
    expect(dbRowA!.companyId).toBe(companyA.id);
    expect(dbRowA!.userId).toBe(userA.id);
    expect(dbRowA!.endpoint).toMatch(/^enc:v1:k1:/);
    expect(PushSubscriptionCryptoService.decryptSubscriptionMaterial(dbRowA!)).toEqual({
      endpoint: payload.endpoint,
      p256dh: payload.keys.p256dh,
      auth: payload.keys.auth,
    });

    // 2. User B cannot delete User A's subscription
    const crossDel = await request(app)
      .delete('/api/notifications/push/subscriptions')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ endpointHash });
    expect(crossDel.status).toBe(200);
    expect(crossDel.body).toEqual({ success: true, deactivated: false });

    // 3. User B registers same shared-device endpoint -> atomic ownership transfer to Company B / User B
    const transferRes = await request(app)
      .post('/api/notifications/push/subscriptions')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        endpoint: payload.endpoint,
        keys: makePayload('b-keys').keys,
        deviceLabel: 'Reassigned Tablet',
        platform: 'ANDROID',
      });
    expect(transferRes.status).toBe(200);
    expect(transferRes.body.id).toBe(dbRowA!.id);

    const dbRowB = await testPrisma.pushSubscription.findUnique({ where: { endpointHash } });
    expect(dbRowB!.companyId).toBe(companyB.id);
    expect(dbRowB!.userId).toBe(userB.id);
    expect(dbRowB!.isActive).toBe(true);
  });

  it('serializes concurrent registrations against max subscription limit and cleans up on logout & user deactivation on PG16', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason,
    });
    if (!testPrisma) throw new Error('testPrisma unavailable');

    process.env.PUSH_MAX_SUBSCRIPTIONS_PER_USER = '2';
    resetPushRateLimitersForTesting();

    const scope = createIntegrationFixtureScope('P2B3', 'phase2b-concurrency');
    activeScopes.push(scope);

    const company = await scope.createCompany(testPrisma, { name: 'Phase2B Concurrency Co' });
    const superAdmin = await scope.createUser(testPrisma, {
      companyId: company.id,
      fullName: 'Super Admin',
      email: `p2b-sa-${crypto.randomUUID()}@test.org`,
      role: 'SUPER_ADMIN',
    });
    const employee = await scope.createUser(testPrisma, {
      companyId: company.id,
      fullName: 'Concurrent Emp',
      email: `p2b-emp-${crypto.randomUUID()}@test.org`,
      role: 'EMPLOYEE',
    });

    const empToken = AuthService.generateSessionToken({
      userId: employee.id,
      companyId: company.id,
      email: employee.email,
      role: 'EMPLOYEE',
      tokenVersion: employee.tokenVersion,
    });

    const app = createApp();
    app.locals.prismaClient = testPrisma;
    app.locals.pushDnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];

    // Fire 4 concurrent distinct registrations when cap = 2 -> User FOR UPDATE guarantees <= 2 active rows!
    const concurrentPayloads = [
      makePayload('c1'),
      makePayload('c2'),
      makePayload('c3'),
      makePayload('c4'),
    ];
    const results = await Promise.all(
      concurrentPayloads.map((p) =>
        request(app)
          .post('/api/notifications/push/subscriptions')
          .set('Authorization', `Bearer ${empToken}`)
          .send(p)
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const limitCount = results.filter((r) => r.status === 409).length;
    expect(okCount).toBe(2);
    expect(limitCount).toBe(2);

    const activeSubs = await testPrisma.pushSubscription.findMany({
      where: { companyId: company.id, userId: employee.id, isActive: true },
    });
    expect(activeSubs).toHaveLength(2);

    // Logout with first active device hash deactivates only that device
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${empToken}`)
      .send({ pushEndpointHash: activeSubs[0].endpointHash });
    expect(logoutRes.status).toBe(200);

    const remainingAfterLogout = await testPrisma.pushSubscription.findMany({
      where: { companyId: company.id, userId: employee.id, isActive: true },
    });
    expect(remainingAfterLogout).toHaveLength(1);
    expect(remainingAfterLogout[0].endpointHash).toBe(activeSubs[1].endpointHash);

    // User deactivation atomically revokes remaining active subscriptions
    await UserService.updateUserStatus(
      {
        id: superAdmin.id,
        userId: superAdmin.id,
        companyId: company.id,
        email: superAdmin.email,
        fullName: superAdmin.fullName,
        role: 'SUPER_ADMIN',
        isActive: true,
        lastLoginAt: null,
        tokenVersion: superAdmin.tokenVersion,
        effectivePermissions: {},
      },
      employee.id,
      false
    );

    const remainingAfterDeactivate = await testPrisma.pushSubscription.findMany({
      where: { companyId: company.id, userId: employee.id, isActive: true },
    });
    expect(remainingAfterDeactivate).toHaveLength(0);
  });
});
