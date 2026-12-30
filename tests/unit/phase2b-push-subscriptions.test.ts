import crypto from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService, SESSION_COOKIE_NAME } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { UserService } from '../../src/server/services/user.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import {
  PushSubscriptionService,
  resolveMaxActiveSubscriptionsPerUser,
} from '../../src/server/services/push-subscription.service.js';
import {
  PushSubscriptionCryptoService,
  hashPushEndpoint,
} from '../../src/server/security/push-subscription-crypto.service.js';
import {
  type PushDnsLookupFn,
  isPrivateOrReservedIpAddress,
  validatePushEndpointUrl,
  validatePushKeyMaterial,
} from '../../src/server/security/push-endpoint-validator.js';

const MOCK_PUBLIC_DNS_LOOKUP: PushDnsLookupFn = async () => [
  { address: '142.250.190.46', family: 4 },
  { address: '2607:f8b0:4005:80b::200a', family: 6 },
];
import { resetPushRateLimitersForTesting } from '../../src/server/controllers/push-subscription.controller.js';
import {
  cleanupCurrentDevicePushOnAccountSwitch,
  cleanupCurrentDevicePushOnLogout,
} from '../../src/client/pwa/pushLifecycle.js';
import { sanitizeAuditMetadata } from '../../src/server/services/audit.service.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';
const USER_A1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const USER_A2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const USER_B1_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const EMPLOYEE_A2_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';

function generateTestP256Keypair(): { publicKey: string; privateKey: string } {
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

const TEST_VAPID_PAIR = generateTestP256Keypair();
const TEST_VAPID_PUBLIC_KEY = TEST_VAPID_PAIR.publicKey;
const TEST_VAPID_PRIVATE_KEY = TEST_VAPID_PAIR.privateKey;
const TEST_VAPID_SUBJECT = 'mailto:security@coreerp-test.org';
const TEST_PUSH_ENC_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

interface StoredSubRow {
  id: string;
  companyId: string;
  userId: string;
  endpointHash: string;
  endpoint: string;
  p256dhEncrypted: string;
  authEncrypted: string;
  encryptionKeyVersion: string;
  deviceLabel: string | null;
  platform: string | null;
  isActive: boolean;
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastFailureStatus: number | null;
  revokedAt: Date | null;
  revokedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredAuditRow {
  companyId: string | null;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  details: string | null;
}

function generateValidKeys() {
  const p256dh = generateTestP256Keypair().publicKey;
  const auth = crypto.randomBytes(16).toString('base64url');
  return { p256dh, auth };
}

function makeValidRegisterPayload(endpointSuffix: string = crypto.randomUUID()) {
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/sub-${endpointSuffix}`,
    expirationTime: null,
    keys: generateValidKeys(),
    deviceLabel: 'Pixel 9 Chrome',
    platform: 'android',
  };
}

function createInMemoryPushDb() {
  const users = new Map<
    string,
    {
      id: string;
      companyId: string;
      email: string;
      fullName: string;
      role: 'SUPER_ADMIN' | 'ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
      isActive: boolean;
      tokenVersion: number;
      lastLoginAt: Date | null;
      passwordHash: string;
      failedLoginAttempts: number;
      lockedUntil: Date | null;
    }
  >([
    [
      USER_A1_ID,
      {
        id: USER_A1_ID,
        companyId: COMPANY_A_ID,
        email: 'emp1@companya.org',
        fullName: 'Employee A1',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
        lastLoginAt: null,
        passwordHash: '',
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    ],
    [
      USER_A2_ID,
      {
        id: USER_A2_ID,
        companyId: COMPANY_A_ID,
        email: 'admin@companya.org',
        fullName: 'Admin A2',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 1,
        lastLoginAt: null,
        passwordHash: '',
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    ],
    [
      USER_B1_ID,
      {
        id: USER_B1_ID,
        companyId: COMPANY_B_ID,
        email: 'emp1@companyb.org',
        fullName: 'Employee B1',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
        lastLoginAt: null,
        passwordHash: '',
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    ],
  ]);

  const subsByHash = new Map<string, StoredSubRow>();
  const auditLogs: StoredAuditRow[] = [];

  const matchesWhere = (row: StoredSubRow, where: Record<string, any> = {}): boolean => {
    if (where.companyId !== undefined && row.companyId !== where.companyId) return false;
    if (where.userId !== undefined && row.userId !== where.userId) return false;
    if (where.endpointHash !== undefined && row.endpointHash !== where.endpointHash) return false;
    if (where.isActive !== undefined && row.isActive !== where.isActive) return false;
    if (where.NOT?.endpointHash !== undefined && row.endpointHash === where.NOT.endpointHash) {
      return false;
    }
    return true;
  };

  const mockClient: any = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      count: vi.fn(async ({ where }: any) => {
        let n = 0;
        for (const u of users.values()) {
          if (where.companyId && u.companyId !== where.companyId) continue;
          if (where.role && u.role !== where.role) continue;
          if (where.isActive !== undefined && u.isActive !== where.isActive) continue;
          n += 1;
        }
        return n;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const u = users.get(where.id);
        if (!u) throw new Error('User not found');
        if (data.isActive !== undefined) u.isActive = data.isActive;
        if (data.tokenVersion?.increment) u.tokenVersion += data.tokenVersion.increment;
        return u;
      }),
    },
    pushSubscription: {
      findUnique: vi.fn(async ({ where }: { where: { endpointHash?: string; id?: string } }) => {
        if (where.endpointHash) {
          return subsByHash.get(where.endpointHash) ?? null;
        }
        for (const row of subsByHash.values()) {
          if (row.id === where.id) return row;
        }
        return null;
      }),
      count: vi.fn(async ({ where }: { where?: Record<string, any> }) => {
        let count = 0;
        for (const row of subsByHash.values()) {
          if (matchesWhere(row, where)) count += 1;
        }
        return count;
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const existing = subsByHash.get(where.endpointHash);
        const now = new Date();
        if (existing) {
          const updated: StoredSubRow = {
            ...existing,
            ...update,
            updatedAt: now,
          };
          subsByHash.set(where.endpointHash, updated);
          return updated;
        }
        const created: StoredSubRow = {
          id: crypto.randomUUID(),
          companyId: create.companyId,
          userId: create.userId,
          endpointHash: create.endpointHash,
          endpoint: create.endpoint,
          p256dhEncrypted: create.p256dhEncrypted,
          authEncrypted: create.authEncrypted,
          encryptionKeyVersion: create.encryptionKeyVersion ?? 'k1',
          deviceLabel: create.deviceLabel ?? null,
          platform: create.platform ?? null,
          isActive: create.isActive ?? true,
          consecutiveFailures: create.consecutiveFailures ?? 0,
          lastSuccessAt: null,
          lastFailureAt: create.lastFailureAt ?? null,
          lastFailureStatus: create.lastFailureStatus ?? null,
          revokedAt: create.revokedAt ?? null,
          revokedReason: create.revokedReason ?? null,
          createdAt: now,
          updatedAt: now,
        };
        subsByHash.set(where.endpointHash, created);
        return created;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        const now = new Date();
        for (const [hash, row] of subsByHash.entries()) {
          if (matchesWhere(row, where)) {
            subsByHash.set(hash, { ...row, ...data, updatedAt: now });
            count += 1;
          }
        }
        return { count };
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: any) => {
        auditLogs.push({
          companyId: data.companyId ?? null,
          userId: data.userId ?? null,
          action: data.action,
          entity: data.entity,
          entityId: data.entityId ?? null,
          details: data.details ?? null,
        });
        return { id: crypto.randomUUID(), ...data };
      }),
    },
    $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(mockClient)),
  };

  return { users, subsByHash, auditLogs, mockClient };
}

function mintTokenFor(user: {
  id: string;
  companyId: string;
  email: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
  tokenVersion: number;
}): string {
  return AuthService.generateSessionToken({
    userId: user.id,
    companyId: user.companyId,
    email: user.email,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
}

describe('CoreERP Phase 2B — Web Push Subscription APIs & Lifecycle', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    resetPushRateLimitersForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();

    process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
    process.env.VAPID_PUBLIC_KEY = TEST_VAPID_PUBLIC_KEY;
    process.env.VAPID_PRIVATE_KEY = TEST_VAPID_PRIVATE_KEY;
    process.env.VAPID_SUBJECT = TEST_VAPID_SUBJECT;
    process.env.PUSH_ENCRYPTION_KEY = TEST_PUSH_ENC_KEY;
    process.env.PUSH_ACTIVE_KEY_ID = 'k1';
    delete process.env.PUSH_MAX_SUBSCRIPTIONS_PER_USER;

    PushSubscriptionCryptoService.init(TEST_PUSH_ENC_KEY, {}, 'k1');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetPushRateLimitersForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    for (const key of [
      'PUSH_NOTIFICATIONS_ENABLED',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
      'PUSH_ENCRYPTION_KEY',
      'PUSH_ACTIVE_KEY_ID',
      'PUSH_HISTORICAL_KEYS',
      'PUSH_MAX_SUBSCRIPTIONS_PER_USER',
      'NODE_ENV',
    ]) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  describe('1. Endpoint URL, SSRF, Redirect & RFC 8291 Key Validation', () => {
    it('accepts valid HTTPS Web Push endpoints from major browser push services', () => {
      const validEndpoints = [
        'https://fcm.googleapis.com/fcm/send/c1234567890:APA91bExampleToken',
        'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABlExample',
        'https://web.push.apple.com/QExampleApplePushEndpointToken12345',
        'https://wns2-bl2p.notify.windows.com/w/?token=AwYAAAB1234567890',
        'https://fcm.googleapis.com:443/fcm/send/with-explicit-443',
      ];
      for (const endpoint of validEndpoints) {
        const res = validatePushEndpointUrl(endpoint);
        expect(res.valid, `Expected valid endpoint: ${endpoint}`).toBe(true);
      }
    });

    it('rejects non-HTTPS protocols, non-443 ports, credentials, fragments, and oversized URLs', () => {
      const invalidEndpoints = [
        'http://fcm.googleapis.com/fcm/send/insecure',
        'javascript:alert(1)',
        'file:///etc/passwd',
        'ftp://push.example.org/sub',
        'data:text/plain;base64,SGVsbG8=',
        'https://user:pass@fcm.googleapis.com/fcm/send/abc',
        'https://fcm.googleapis.com:8443/fcm/send/abc',
        'https://fcm.googleapis.com:80/fcm/send/abc',
        'https://fcm.googleapis.com/fcm/send/abc#fragment',
        'https://fcm.googleapis.com/',
        `https://fcm.googleapis.com/fcm/send/${'a'.repeat(2050)}`,
        'https://fcm.googleapis.com/fcm/send/has space',
        'https://fcm.googleapis.com/fcm/send/has\nnewline',
        'https://fcm.googleapis.com/fcm\\send/backslash',
      ];
      for (const endpoint of invalidEndpoints) {
        const res = validatePushEndpointUrl(endpoint);
        expect(res.valid, `Expected invalid endpoint: ${endpoint}`).toBe(false);
      }
    });

    it('blocks SSRF targets: localhost, private IPv4/IPv6, link-local metadata, encoded IPs, internal suffixes, and unsafe redirects', () => {
      const ssrfTargets = [
        'https://localhost/push/123',
        'https://sub.localhost/push/123',
        'https://127.0.0.1/push/123',
        'https://127.0.1.1/push/123',
        'https://0.0.0.0/push/123',
        'https://10.0.0.5/push/123',
        'https://172.16.5.4/push/123',
        'https://192.168.1.50/push/123',
        'https://169.254.169.254/latest/meta-data/',
        'https://100.64.0.1/push/123',
        'https://2130706433/push/123', // integer 127.0.0.1
        'https://0x7f000001/push/123', // hex 127.0.0.1
        'https://0177.0.0.1/push/123', // octal 127.0.0.1
        'https://[::1]/push/123',
        'https://[fe80::1]/push/123',
        'https://[fc00::1]/push/123',
        'https://[fd12:3456:789a::1]/push/123',
        'https://[::ffff:127.0.0.1]/push/123',
        'https://[::ffff:169.254.169.254]/latest/meta-data/',
        'https://8.8.8.8/push/raw-public-ip-blocked',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://push.service.internal/v1/send',
        'https://printer.local/push/123',
        'https://intranet.corp/push/123',
        'https://singlelabel/push/123',
        'https://fcm.googleapis.com/fcm/../../etc/passwd',
        'https://fcm.googleapis.com/fcm/%2e%2e/secret',
        'https://fcm.googleapis.com/redirect?url=https://169.254.169.254/meta',
        'https://fcm.googleapis.com/redirect?next=http://127.0.0.1:3000/api/health',
        'https://fcm.googleapis.com/redirect?target=//evil.example.org/hook',
      ];
      for (const endpoint of ssrfTargets) {
        const res = validatePushEndpointUrl(endpoint);
        expect(res.valid, `Expected SSRF/redirect target blocked: ${endpoint}`).toBe(false);
      }

      // Also confirm exported resolved-IP helper catches all private/reserved IPv4 & IPv6 ranges
      expect(isPrivateOrReservedIpAddress('127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('10.20.30.40')).toBe(true);
      expect(isPrivateOrReservedIpAddress('172.31.255.1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('192.168.0.1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('169.254.169.254')).toBe(true);
      expect(isPrivateOrReservedIpAddress('::1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('fe80::1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('fd00::1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('::ffff:127.0.0.1')).toBe(true);
      expect(isPrivateOrReservedIpAddress('142.250.190.46')).toBe(false);
      expect(isPrivateOrReservedIpAddress('2607:f8b0:4005:80b::200e')).toBe(false);
    });

    it('strictly validates RFC 8291 p256dh (65-byte uncompressed P-256) and auth (16-byte) keys', () => {
      const valid = generateValidKeys();
      expect(validatePushKeyMaterial(valid.p256dh, valid.auth).valid).toBe(true);

      // Wrong prefix (0x02 compressed instead of 0x04 uncompressed)
      const compressedKey = Buffer.concat([Buffer.from([0x02]), crypto.randomBytes(64)]).toString(
        'base64url'
      );
      expect(validatePushKeyMaterial(compressedKey, valid.auth).valid).toBe(false);

      // Wrong p256dh byte length
      const shortKey = Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(32)]).toString(
        'base64url'
      );
      expect(validatePushKeyMaterial(shortKey, valid.auth).valid).toBe(false);

      // Wrong auth byte length
      const shortAuth = crypto.randomBytes(12).toString('base64url');
      expect(validatePushKeyMaterial(valid.p256dh, shortAuth).valid).toBe(false);

      // Invalid base64url chars
      expect(validatePushKeyMaterial('not+valid/base64!', valid.auth).valid).toBe(false);
    });
  });

  describe('2. Config, Registration, Encryption, Ownership Transfer, Limits & Tenant Isolation (HTTP API)', () => {
    function setupAppWithDb(dnsLookupFn: PushDnsLookupFn = MOCK_PUBLIC_DNS_LOOKUP) {
      const db = createInMemoryPushDb();
      const app = createApp();
      app.locals.prismaClient = db.mockClient;
      app.locals.pushDnsLookupFn = dnsLookupFn;

      vi.spyOn(prisma.user, 'findUnique').mockImplementation(((args: any) =>
        db.mockClient.user.findUnique(args)) as any);
      vi.spyOn(prisma.user, 'update').mockImplementation(((args: any) =>
        db.mockClient.user.update(args)) as any);
      vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({} as never);

      return { app, db };
    }

    it('GET /api/notifications/push/config exposes only safe config and never leaks secrets', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);

      const res = await request(app)
        .get('/api/notifications/push/config')
        .set('Authorization', `Bearer ${tokenA1}`);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store, no-cache, must-revalidate');
      expect(res.body).toEqual({
        enabled: true,
        vapidPublicKey: TEST_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      });

      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain(TEST_VAPID_PRIVATE_KEY);
      expect(serialized).not.toContain(TEST_VAPID_SUBJECT);
      expect(serialized).not.toContain(TEST_PUSH_ENC_KEY);
    });

    it('handles disabled push configuration cleanly on config, POST (503), and DELETE (200 idempotent)', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'false';

      const cfgRes = await request(app)
        .get('/api/notifications/push/config')
        .set('Authorization', `Bearer ${tokenA1}`);
      expect(cfgRes.status).toBe(200);
      expect(cfgRes.body).toEqual({
        enabled: false,
        vapidPublicKey: null,
        maxSubscriptionsPerUser: 10,
      });

      const postRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send(makeValidRegisterPayload());
      expect(postRes.status).toBe(503);
      expect(postRes.body.error.code).toBe('PUSH_NOTIFICATIONS_DISABLED');

      // DELETE still works idempotently when push is disabled (logout cleanup safety)
      const delRes = await request(app)
        .delete('/api/notifications/push/subscriptions/all')
        .set('Authorization', `Bearer ${tokenA1}`);
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ success: true, deactivatedCount: 0 });
    });

    it('registers valid subscription with AES-256-GCM encryption at rest, sanitized audit logs, and zero secrets in response', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      const payload = makeValidRegisterPayload('device-1');

      const res = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send(payload);

      expect(res.status).toBe(200);
      expect(res.body.isActive).toBe(true);
      expect(res.body.endpointHash).toBe(hashPushEndpoint(payload.endpoint));
      expect(res.body.deviceLabel).toBe('Pixel 9 Chrome');
      expect(res.body.platform).toBe('ANDROID');
      expect(res.body.endpoint).toBeUndefined();
      expect(res.body.p256dh).toBeUndefined();
      expect(res.body.p256dhEncrypted).toBeUndefined();
      expect(res.body.auth).toBeUndefined();
      expect(res.body.authEncrypted).toBeUndefined();

      const stored = db.subsByHash.get(hashPushEndpoint(payload.endpoint))!;
      expect(stored).toBeDefined();
      expect(stored.companyId).toBe(COMPANY_A_ID);
      expect(stored.userId).toBe(USER_A1_ID);
      expect(stored.endpoint).toMatch(/^enc:v1:k1:/);
      expect(stored.p256dhEncrypted).toMatch(/^enc:v1:k1:/);
      expect(stored.authEncrypted).toMatch(/^enc:v1:k1:/);
      expect(stored.endpoint).not.toContain(payload.endpoint);
      expect(stored.p256dhEncrypted).not.toContain(payload.keys.p256dh);
      expect(stored.authEncrypted).not.toContain(payload.keys.auth);

      // Decrypt round-trip via Phase 2A crypto service
      const decrypted = PushSubscriptionCryptoService.decryptSubscriptionMaterial(stored);
      expect(decrypted).toEqual({
        endpoint: payload.endpoint,
        p256dh: payload.keys.p256dh,
        auth: payload.keys.auth,
      });

      // Audit log never contains raw endpoint, p256dh, or auth
      expect(db.auditLogs).toHaveLength(1);
      expect(db.auditLogs[0].action).toBe('PUSH_SUBSCRIPTION_REGISTERED');
      expect(db.auditLogs[0].details).not.toContain(payload.endpoint);
      expect(db.auditLogs[0].details).not.toContain(payload.keys.p256dh);
      expect(db.auditLogs[0].details).not.toContain(payload.keys.auth);

      // AuditService sanitizer explicitly redacts p256dh & vapid keys as defense-in-depth
      const sanitized = sanitizeAuditMetadata({
        endpointHash: stored.endpointHash,
        p256dh: payload.keys.p256dh,
        vapidPrivateKey: TEST_VAPID_PRIVATE_KEY,
        auth: payload.keys.auth,
      }) as Record<string, unknown>;
      expect(sanitized.endpointHash).toBe(stored.endpointHash);
      expect(sanitized.p256dh).toBe('[REDACTED]');
      expect(sanitized.vapidPrivateKey).toBe('[REDACTED]');
      expect(sanitized.auth).toBe('[REDACTED]');
    });

    it('rejects client-supplied ownership fields, malformed payloads, and oversized bodies (>16kb)', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);

      // Extra ownership fields rejected by strict Zod schema
      const spoofRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          ...makeValidRegisterPayload('spoof'),
          userId: USER_B1_ID,
          companyId: COMPANY_B_ID,
        });
      expect(spoofRes.status).toBe(400);
      expect(spoofRes.body.error.code).toBe('VALIDATION_ERROR');

      // SSRF endpoint rejected
      const ssrfRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          ...makeValidRegisterPayload(),
          endpoint: 'https://169.254.169.254/latest/meta-data/',
        });
      expect(ssrfRes.status).toBe(400);
      expect(ssrfRes.body.error.code).toBe('UNSAFE_PUSH_ENDPOINT_HOST');

      // Oversized payload (>16kb) rejected by tight route JSON limit
      const hugeRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          ...makeValidRegisterPayload(),
          deviceLabel: 'x'.repeat(20_000),
        });
      expect(hugeRes.status).toBe(413);
    });

    it('handles duplicate endpoint registration idempotently and atomically transfers ownership across users/companies without leaking prior owner', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      const tokenB1 = mintTokenFor(db.users.get(USER_B1_ID)!);
      const sharedEndpoint = `https://fcm.googleapis.com/fcm/send/shared-${crypto.randomUUID()}`;
      const endpointHash = hashPushEndpoint(sharedEndpoint);

      // 1. User A1 registers
      const first = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          endpoint: sharedEndpoint,
          keys: generateValidKeys(),
          deviceLabel: 'Shared Tablet',
          platform: 'ANDROID',
        });
      expect(first.status).toBe(200);
      expect(db.subsByHash.size).toBe(1);

      // 2. Duplicate registration by same user updates keys without creating a second row
      const refreshedKeys = generateValidKeys();
      const duplicate = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          endpoint: sharedEndpoint,
          keys: refreshedKeys,
          deviceLabel: 'Shared Tablet v2',
          platform: 'ANDROID',
        });
      expect(duplicate.status).toBe(200);
      expect(duplicate.body.id).toBe(first.body.id);
      expect(db.subsByHash.size).toBe(1);

      // 3. User B1 (Company B) registers the exact same shared-device endpoint -> atomic ownership transfer!
      const bKeys = generateValidKeys();
      const transferred = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenB1}`)
        .send({
          endpoint: sharedEndpoint,
          keys: bKeys,
          deviceLabel: 'User B Tablet',
          platform: 'ANDROID',
        });
      expect(transferred.status).toBe(200);
      expect(transferred.body.id).toBe(first.body.id);
      // Response must not leak previous owner or transferred flag
      expect(transferred.body).not.toHaveProperty('previousOwner');
      expect(transferred.body).not.toHaveProperty('transferred');
      expect(db.subsByHash.size).toBe(1);

      const stored = db.subsByHash.get(endpointHash)!;
      expect(stored.companyId).toBe(COMPANY_B_ID);
      expect(stored.userId).toBe(USER_B1_ID);
      expect(stored.isActive).toBe(true);
      expect(PushSubscriptionCryptoService.decryptSubscriptionMaterial(stored)).toEqual({
        endpoint: sharedEndpoint,
        p256dh: bKeys.p256dh,
        auth: bKeys.auth,
      });

      // Previous company audit log gets isolated reassignment notice with ZERO new-company IDs
      const reassignedAudit = db.auditLogs.find(
        (l) => l.action === 'PUSH_SUBSCRIPTION_REASSIGNED_AWAY'
      );
      expect(reassignedAudit).toBeDefined();
      expect(reassignedAudit!.companyId).toBe(COMPANY_A_ID);
      expect(reassignedAudit!.userId).toBe(USER_A1_ID);
      expect(reassignedAudit!.details).not.toContain(COMPANY_B_ID);
      expect(reassignedAudit!.details).not.toContain(USER_B1_ID);
    });

    it('enforces configurable maximum active subscriptions per user (default 10 and custom env cap)', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);

      // Default is 10
      expect(resolveMaxActiveSubscriptionsPerUser()).toBe(10);

      // Configure cap to 3 for fast verification
      process.env.PUSH_MAX_SUBSCRIPTIONS_PER_USER = '3';
      expect(resolveMaxActiveSubscriptionsPerUser()).toBe(3);

      const firstPayload = makeValidRegisterPayload('cap-1');
      for (const payload of [
        firstPayload,
        makeValidRegisterPayload('cap-2'),
        makeValidRegisterPayload('cap-3'),
      ]) {
        const res = await request(app)
          .post('/api/notifications/push/subscriptions')
          .set('Authorization', `Bearer ${tokenA1}`)
          .send(payload);
        expect(res.status).toBe(200);
      }

      // 4th distinct device rejected with 409 PUSH_SUBSCRIPTION_LIMIT_REACHED
      const fourthRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send(makeValidRegisterPayload('cap-4'));
      expect(fourthRes.status).toBe(409);
      expect(fourthRes.body.error.code).toBe('PUSH_SUBSCRIPTION_LIMIT_REACHED');

      // Refreshing an existing active device at the cap still succeeds
      const refreshRes = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          ...firstPayload,
          keys: generateValidKeys(),
          deviceLabel: 'Refreshed Device 1',
        });
      expect(refreshRes.status).toBe(200);

      // Deactivating one device frees a slot for a new registration
      const delRes = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ endpointHash: hashPushEndpoint(firstPayload.endpoint) });
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ success: true, deactivated: true });

      const retryFourth = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send(makeValidRegisterPayload('cap-4'));
      expect(retryFourth.status).toBe(200);
    });

    it('enforces current-device deletion isolation, delete-all scoping, and idempotency', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      const tokenA2 = mintTokenFor(db.users.get(USER_A2_ID)!);
      const tokenB1 = mintTokenFor(db.users.get(USER_B1_ID)!);

      const pA1_d1 = makeValidRegisterPayload('a1-d1');
      const pA1_d2 = makeValidRegisterPayload('a1-d2');
      const pA2_d1 = makeValidRegisterPayload('a2-d1');
      const pB1_d1 = makeValidRegisterPayload('b1-d1');

      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenA1}`).send(pA1_d1).expect(200);
      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenA1}`).send(pA1_d2).expect(200);
      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenA2}`).send(pA2_d1).expect(200);
      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenB1}`).send(pB1_d1).expect(200);

      // User A2 attempts to delete User A1's subscription -> returns 200 deactivated:false without modifying A1 or leaking existence
      const crossUserDel = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA2}`)
        .send({ endpointHash: hashPushEndpoint(pA1_d1.endpoint) });
      expect(crossUserDel.status).toBe(200);
      expect(crossUserDel.body).toEqual({ success: true, deactivated: false });
      expect(db.subsByHash.get(hashPushEndpoint(pA1_d1.endpoint))!.isActive).toBe(true);

      // User B1 attempts to delete Company A's subscription -> untouched
      const crossTenantDel = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenB1}`)
        .send({ endpointHash: hashPushEndpoint(pA1_d1.endpoint) });
      expect(crossTenantDel.status).toBe(200);
      expect(crossTenantDel.body).toEqual({ success: true, deactivated: false });
      expect(db.subsByHash.get(hashPushEndpoint(pA1_d1.endpoint))!.isActive).toBe(true);

      // User A1 deletes own device 1 by endpoint -> deactivated:true, repeat -> idempotent deactivated:false
      const ownDel1 = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ endpoint: pA1_d1.endpoint });
      expect(ownDel1.status).toBe(200);
      expect(ownDel1.body).toEqual({ success: true, deactivated: true });

      const ownDel1Repeat = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ endpointHash: hashPushEndpoint(pA1_d1.endpoint) });
      expect(ownDel1Repeat.status).toBe(200);
      expect(ownDel1Repeat.body).toEqual({ success: true, deactivated: false });

      // User A1 calls DELETE /subscriptions/all -> deactivates only A1's remaining device 2; A2 and B1 remain active
      const delAll = await request(app)
        .delete('/api/notifications/push/subscriptions/all')
        .set('Authorization', `Bearer ${tokenA1}`);
      expect(delAll.status).toBe(200);
      expect(delAll.body).toEqual({ success: true, deactivatedCount: 1 });
      expect(db.subsByHash.get(hashPushEndpoint(pA1_d2.endpoint))!.isActive).toBe(false);
      expect(db.subsByHash.get(hashPushEndpoint(pA2_d1.endpoint))!.isActive).toBe(true);
      expect(db.subsByHash.get(hashPushEndpoint(pB1_d1.endpoint))!.isActive).toBe(true);

      // Repeat DELETE /subscriptions/all -> idempotent 0
      const delAllRepeat = await request(app)
        .delete('/api/notifications/push/subscriptions/all')
        .set('Authorization', `Bearer ${tokenA1}`);
      expect(delAllRepeat.status).toBe(200);
      expect(delAllRepeat.body).toEqual({ success: true, deactivatedCount: 0 });
    });

    it('rejects unauthenticated requests (401), preview mode (403), missing CSRF headers (403), and excessive requests (429)', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);

      // 1. Unauthenticated -> 401
      await request(app).get('/api/notifications/push/config').expect(401);
      await request(app).post('/api/notifications/push/subscriptions').send(makeValidRegisterPayload()).expect(401);
      await request(app).delete('/api/notifications/push/subscriptions').send({ endpointHash: 'a'.repeat(64) }).expect(401);
      await request(app).delete('/api/notifications/push/subscriptions/all').expect(401);

      // 2. Preview session -> 403 PREVIEW_MODE_READ_ONLY
      const previewActor: AuthUser = {
        id: 'preview-user',
        userId: 'preview-user',
        companyId: COMPANY_A_ID,
        email: 'preview@coreerp.local',
        fullName: 'Preview User',
        role: 'SUPER_ADMIN',
        isActive: true,
        isPreview: true,
        lastLoginAt: null,
        tokenVersion: 1,
        effectivePermissions: {},
      };
      await expect(
        PushSubscriptionService.registerSubscription(previewActor, makeValidRegisterPayload())
      ).rejects.toMatchObject({ statusCode: 403, code: 'PREVIEW_MODE_READ_ONLY' });
      await expect(
        PushSubscriptionService.deactivateCurrentDeviceSubscription(previewActor, {
          endpointHash: 'a'.repeat(64),
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'PREVIEW_MODE_READ_ONLY' });
      await expect(
        PushSubscriptionService.deactivateAllUserSubscriptions(previewActor)
      ).rejects.toMatchObject({ statusCode: 403, code: 'PREVIEW_MODE_READ_ONLY' });

      // 3. Cookie-authenticated CSRF protection (missing Origin & X-Requested-With -> 403)
      const csrfMissingOrigin = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA1}`)
        .send(makeValidRegisterPayload());
      expect(csrfMissingOrigin.status).toBe(403);
      expect(csrfMissingOrigin.body.error.code).toBe('CSRF_ORIGIN_MISSING');

      const csrfMissingHeader = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA1}`)
        .send(makeValidRegisterPayload());
      expect(csrfMissingHeader.status).toBe(403);
      expect(csrfMissingHeader.body.error.code).toBe('CSRF_HEADER_REQUIRED');

      const csrfCrossOrigin = await request(app)
        .delete('/api/notifications/push/subscriptions/all')
        .set('Host', 'erp.example.org')
        .set('Origin', 'https://attacker.evil')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA1}`);
      expect(csrfCrossOrigin.status).toBe(403);
      expect(csrfCrossOrigin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

      // Valid same-origin cookie + X-Requested-With succeeds
      const csrfValid = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA1}`)
        .send(makeValidRegisterPayload('csrf-ok'));
      expect(csrfValid.status).toBe(200);

      // 4. Rate limiting on mutation endpoints (max 20 per 15m -> 21st returns 429 + Retry-After)
      resetPushRateLimitersForTesting();
      for (let i = 0; i < 20; i++) {
        const ok = await request(app)
          .delete('/api/notifications/push/subscriptions/all')
          .set('Authorization', `Bearer ${tokenA1}`);
        expect(ok.status).toBe(200);
      }
      const limited = await request(app)
        .delete('/api/notifications/push/subscriptions/all')
        .set('Authorization', `Bearer ${tokenA1}`);
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    it('retries cleanly on concurrent identical-endpoint unique violation (P2002)', async () => {
      const db = createInMemoryPushDb();
      let firstUpsertFailed = false;
      const originalUpsert = db.mockClient.pushSubscription.upsert;
      db.mockClient.pushSubscription.upsert = vi.fn(async (args: any) => {
        if (!firstUpsertFailed) {
          firstUpsertFailed = true;
          const uniqueErr = new Error('Unique constraint failed on endpointHash');
          (uniqueErr as { code?: string }).code = 'P2002';
          throw uniqueErr;
        }
        return originalUpsert(args);
      });

      const actor: AuthUser = {
        id: USER_A1_ID,
        userId: USER_A1_ID,
        companyId: COMPANY_A_ID,
        email: 'emp1@companya.org',
        fullName: 'Employee A1',
        role: 'EMPLOYEE',
        isActive: true,
        lastLoginAt: null,
        tokenVersion: 1,
        effectivePermissions: {},
      };

      const res = await PushSubscriptionService.registerSubscription(
        actor,
        makeValidRegisterPayload('concurrent'),
        { prismaClient: db.mockClient, dnsLookupFn: MOCK_PUBLIC_DNS_LOOKUP }
      );
      expect(res.isActive).toBe(true);
      expect(db.mockClient.pushSubscription.upsert).toHaveBeenCalledTimes(2);
    });

    it('enforces DNS A/AAAA validation BEFORE persistence and blocks private, mixed, timeout, empty, and failing DNS answers', async () => {
      const upsertCases: Array<{
        label: string;
        lookupFn: PushDnsLookupFn;
        expectedCode: string;
      }> = [
        {
          label: 'private IPv4',
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
          expectedCode: 'UNSAFE_PUSH_ENDPOINT_HOST',
        },
        {
          label: 'IPv4 192.88.99.0/24',
          lookupFn: async () => [{ address: '192.88.99.1', family: 4 }],
          expectedCode: 'UNSAFE_PUSH_ENDPOINT_HOST',
        },
        {
          label: 'IPv4-mapped IPv6 bypass attempt',
          lookupFn: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
          expectedCode: 'UNSAFE_PUSH_ENDPOINT_HOST',
        },
        {
          label: 'mixed public + private DNS',
          lookupFn: async () => [
            { address: '142.250.190.46', family: 4 },
            { address: '10.0.0.15', family: 4 },
          ],
          expectedCode: 'UNSAFE_PUSH_ENDPOINT_HOST',
        },
        {
          label: 'empty DNS answer',
          lookupFn: async () => [],
          expectedCode: 'PUSH_ENDPOINT_DNS_EMPTY',
        },
        {
          label: 'DNS failure',
          lookupFn: async () => {
            throw new Error('ENOTFOUND');
          },
          expectedCode: 'PUSH_ENDPOINT_DNS_FAILED',
        },
        {
          label: 'DNS timeout',
          lookupFn: () =>
            new Promise((resolve) => {
              setTimeout(() => resolve([{ address: '142.250.190.46', family: 4 }]), 400);
            }),
          expectedCode: 'PUSH_ENDPOINT_DNS_TIMEOUT',
        },
      ];

      for (const tc of upsertCases) {
        const { app, db } = setupAppWithDb(tc.lookupFn);
        app.locals.pushDnsTimeoutMs = 100;
        const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
        const upsertSpy = vi.spyOn(db.mockClient.pushSubscription, 'upsert');

        const res = await request(app)
          .post('/api/notifications/push/subscriptions')
          .set('Authorization', `Bearer ${tokenA1}`)
          .send(makeValidRegisterPayload(`blocked-${tc.label.replace(/\s+/g, '-')}`));

        expect(res.status, `Expected 400 for ${tc.label}`).toBe(400);
        expect(res.body.error.code, `Expected ${tc.expectedCode} for ${tc.label}`).toBe(
          tc.expectedCode
        );
        expect(upsertSpy).not.toHaveBeenCalled();
        expect(db.subsByHash.size).toBe(0);
      }
    });

    it('canonicalizes equivalent host case and explicit :443 consistently across registration and deletion while preserving opaque endpoint tokens', async () => {
      const { app, db } = setupAppWithDb();
      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);

      const canonicalEndpoint =
        'https://fcm.googleapis.com/fcm/send/CaseSensitive_Opaque%2BToken%3D%3D';
      const variantEndpoint =
        'HTTPS://FCM.GOOGLEAPIS.COM:443/fcm/send/CaseSensitive_Opaque%2BToken%3D%3D';
      const expectedHash = hashPushEndpoint(canonicalEndpoint);

      // Register using uppercase host + explicit :443
      const reg1 = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          endpoint: variantEndpoint,
          expirationTime: null,
          keys: generateValidKeys(),
          deviceLabel: 'Variant Phone',
          platform: 'ANDROID',
        });
      expect(reg1.status).toBe(200);
      expect(reg1.body.endpointHash).toBe(expectedHash);
      expect(db.subsByHash.size).toBe(1);

      // Verify decrypted endpoint is canonicalized host/port with opaque token untouched
      const stored = db.subsByHash.get(expectedHash)!;
      const decrypted = PushSubscriptionCryptoService.decryptSubscriptionMaterial(stored);
      expect(decrypted.endpoint).toBe(canonicalEndpoint);

      // Re-registering canonical lowercase without :443 updates the SAME row (no duplicate)
      const reg2 = await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({
          endpoint: canonicalEndpoint,
          expirationTime: null,
          keys: generateValidKeys(),
          deviceLabel: 'Canonical Phone',
          platform: 'ANDROID',
        });
      expect(reg2.status).toBe(200);
      expect(reg2.body.id).toBe(reg1.body.id);
      expect(db.subsByHash.size).toBe(1);

      // Deleting by uppercase + :443 endpoint resolves to the exact same canonical hash and deactivates it
      const del = await request(app)
        .delete('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ endpoint: variantEndpoint });
      expect(del.status).toBe(200);
      expect(del.body).toEqual({ success: true, deactivated: true });
      expect(db.subsByHash.get(expectedHash)!.isActive).toBe(false);
    });
  });

  describe('3. Lifecycle Integrations: Logout, Account Switch & User Deactivation', () => {
    it('POST /api/auth/logout deactivates only the current device push subscription while keeping other devices active and preserving session revocation', async () => {
      const db = createInMemoryPushDb();
      const app = createApp();
      app.locals.prismaClient = db.mockClient;
      app.locals.pushDnsLookupFn = MOCK_PUBLIC_DNS_LOOKUP;

      vi.spyOn(prisma.user, 'findUnique').mockImplementation(((args: any) =>
        db.mockClient.user.findUnique(args)) as any);
      vi.spyOn(prisma.user, 'update').mockImplementation(((args: any) =>
        db.mockClient.user.update(args)) as any);
      vi.spyOn(prisma.pushSubscription, 'updateMany').mockImplementation(((args: any) =>
        db.mockClient.pushSubscription.updateMany(args)) as any);
      vi.spyOn(prisma.auditLog, 'create').mockImplementation(((args: any) =>
        db.mockClient.auditLog.create(args)) as any);
      vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({} as never);

      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      const dev1 = makeValidRegisterPayload('logout-d1');
      const dev2 = makeValidRegisterPayload('logout-d2');

      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenA1}`).send(dev1).expect(200);
      await request(app).post('/api/notifications/push/subscriptions').set('Authorization', `Bearer ${tokenA1}`).send(dev2).expect(200);

      const hash1 = hashPushEndpoint(dev1.endpoint);
      const hash2 = hashPushEndpoint(dev2.endpoint);

      const logoutRes = await request(app)
        .post('/api/auth/logout')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send({ pushEndpointHash: hash1 });

      expect(logoutRes.status).toBe(200);
      expect(logoutRes.body.success).toBe(true);
      // Session tokenVersion incremented
      expect(db.users.get(USER_A1_ID)!.tokenVersion).toBe(2);
      // Only current device deactivated
      expect(db.subsByHash.get(hash1)!.isActive).toBe(false);
      expect(db.subsByHash.get(hash1)!.revokedReason).toBe('USER_LOGOUT');
      expect(db.subsByHash.get(hash2)!.isActive).toBe(true);
    });

    it('POST /api/auth/login account switch deactivates previous account device subscription without disrupting login', async () => {
      const db = createInMemoryPushDb();
      const app = createApp();
      app.locals.prismaClient = db.mockClient;
      app.locals.pushDnsLookupFn = MOCK_PUBLIC_DNS_LOOKUP;

      vi.spyOn(prisma.user, 'findUnique').mockImplementation(((args: any) =>
        db.mockClient.user.findUnique(args)) as any);
      vi.spyOn(prisma.pushSubscription, 'updateMany').mockImplementation(((args: any) =>
        db.mockClient.pushSubscription.updateMany(args)) as any);
      vi.spyOn(prisma.auditLog, 'create').mockImplementation(((args: any) =>
        db.mockClient.auditLog.create(args)) as any);
      vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({} as never);

      const tokenA1 = mintTokenFor(db.users.get(USER_A1_ID)!);
      const sharedDev = makeValidRegisterPayload('switch-dev');
      await request(app)
        .post('/api/notifications/push/subscriptions')
        .set('Authorization', `Bearer ${tokenA1}`)
        .send(sharedDev)
        .expect(200);

      const sharedHash = hashPushEndpoint(sharedDev.endpoint);
      const tokenB1 = mintTokenFor(db.users.get(USER_B1_ID)!);

      vi.spyOn(AuthService, 'login').mockResolvedValue({
        sessionToken: tokenB1,
        response: {
          user: {
            id: USER_B1_ID,
            userId: USER_B1_ID,
            companyId: COMPANY_B_ID,
            email: 'emp1@companyb.org',
            fullName: 'Employee B1',
            role: 'EMPLOYEE',
            isActive: true,
            lastLoginAt: new Date().toISOString(),
            tokenVersion: 1,
            effectivePermissions: {},
          },
          company: {
            id: COMPANY_B_ID,
            code: 'COMPB',
            name: 'Company B',
            currency: 'USD',
            timezone: 'UTC',
          } as any,
        },
      });

      const loginRes = await request(app)
        .post('/api/auth/login')
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokenA1}`)
        .send({
          email: 'emp1@companyb.org',
          password: 'ValidPassword123!',
          pushEndpointHash: sharedHash,
        });

      expect(loginRes.status).toBe(200);
      expect(db.subsByHash.get(sharedHash)!.isActive).toBe(false);
      expect(db.subsByHash.get(sharedHash)!.revokedReason).toBe('ACCOUNT_SWITCHED');
    });

    it('UserService.updateUserStatus(false) and EmployeeService.toggleEmployeeLoginStatus(false) deactivate all active subscriptions for that user only', async () => {
      const db = createInMemoryPushDb();

      vi.spyOn(prisma.user, 'findUnique').mockImplementation(((args: any) =>
        db.mockClient.user.findUnique(args)) as any);
      vi.spyOn(prisma.user, 'count').mockImplementation(((args: any) =>
        db.mockClient.user.count(args)) as any);
      vi.spyOn(prisma.user, 'update').mockImplementation(((args: any) =>
        db.mockClient.user.update(args)) as any);
      // Phase 5B exit guard queries prisma.employee.findFirst({ where: { companyId, userId, status: 'EXITED' } });
      // users in this lifecycle deactivation test are active (non-exited) accounts.
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.pushSubscription, 'updateMany').mockImplementation(((args: any) =>
        db.mockClient.pushSubscription.updateMany(args)) as any);
      vi.spyOn(prisma.auditLog, 'create').mockImplementation(((args: any) =>
        db.mockClient.auditLog.create(args)) as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(((cb: any) =>
        cb(db.mockClient)) as any);

      // Seed active subscriptions for USER_A1 (Company A), USER_A2 (Company A), USER_B1 (Company B)
      const now = new Date();
      const seedSub = (companyId: string, userId: string, tag: string) => {
        const enc = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
          endpoint: `https://fcm.googleapis.com/fcm/send/${tag}`,
          ...generateValidKeys(),
        });
        db.subsByHash.set(enc.endpointHash, {
          id: crypto.randomUUID(),
          companyId,
          userId,
          ...enc,
          deviceLabel: tag,
          platform: 'ANDROID',
          isActive: true,
          consecutiveFailures: 0,
          lastSuccessAt: null,
          lastFailureAt: null,
          lastFailureStatus: null,
          revokedAt: null,
          revokedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        return enc.endpointHash;
      };

      const a1Hash = seedSub(COMPANY_A_ID, USER_A1_ID, 'user-a1');
      const a2Hash = seedSub(COMPANY_A_ID, USER_A2_ID, 'user-a2');
      const b1Hash = seedSub(COMPANY_B_ID, USER_B1_ID, 'user-b1');

      const adminActor: AuthUser = {
        id: USER_A2_ID,
        userId: USER_A2_ID,
        companyId: COMPANY_A_ID,
        email: 'admin@companya.org',
        fullName: 'Admin A2',
        role: 'ADMIN',
        isActive: true,
        lastLoginAt: null,
        tokenVersion: 1,
        effectivePermissions: {},
      };

      // 1. Deactivate USER_A1 via UserService.updateUserStatus
      await UserService.updateUserStatus(adminActor, USER_A1_ID, false, 'corr-deact-1');
      expect(db.users.get(USER_A1_ID)!.isActive).toBe(false);
      expect(db.subsByHash.get(a1Hash)!.isActive).toBe(false);
      expect(db.subsByHash.get(a1Hash)!.revokedReason).toBe('USER_DEACTIVATED');
      // Other users in Company A and Company B untouched
      expect(db.subsByHash.get(a2Hash)!.isActive).toBe(true);
      expect(db.subsByHash.get(b1Hash)!.isActive).toBe(true);

      // 2. Deactivate USER_A2 via EmployeeService.toggleEmployeeLoginStatus
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: EMPLOYEE_A2_ID,
        companyId: COMPANY_A_ID,
        userId: USER_A2_ID,
        user: db.users.get(USER_A2_ID),
      } as any);
      vi.spyOn(EmployeeService, 'getEmployeeById').mockResolvedValue({
        id: EMPLOYEE_A2_ID,
        companyId: COMPANY_A_ID,
      } as any);

      const superAdminActor: AuthUser = {
        ...adminActor,
        id: '99999999-9999-4999-8999-999999999999',
        userId: '99999999-9999-4999-8999-999999999999',
        role: 'SUPER_ADMIN',
      };

      await EmployeeService.toggleEmployeeLoginStatus(
        superAdminActor,
        EMPLOYEE_A2_ID,
        false,
        'corr-emp-deact'
      );
      expect(db.subsByHash.get(a2Hash)!.isActive).toBe(false);
      expect(db.subsByHash.get(a2Hash)!.revokedReason).toBe('USER_DEACTIVATED');
      // Company B still completely untouched
      expect(db.subsByHash.get(b1Hash)!.isActive).toBe(true);
    });

    it('client pushLifecycle helpers deactivate on server & unsubscribe locally on logout and account switch without throwing', async () => {
      const mockEndpoint = 'https://fcm.googleapis.com/fcm/send/client-browser-sub';
      const unsubscribeMock = vi.fn().mockResolvedValue(true);
      const getSubscriptionMock = vi.fn().mockResolvedValue({
        endpoint: mockEndpoint,
        unsubscribe: unsubscribeMock,
      });

      const originalWindow = (globalThis as any).window;
      const originalNavigator = (globalThis as any).navigator;
      Object.defineProperty(globalThis, 'window', {
        value: {},
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          serviceWorker: {
            getRegistration: vi.fn().mockResolvedValue({
              pushManager: { getSubscription: getSubscriptionMock },
            }),
          },
        },
        configurable: true,
        writable: true,
      });

      try {
        const serverDeactivate = vi.fn().mockResolvedValue({ success: true, deactivated: true });
        const logoutResult = await cleanupCurrentDevicePushOnLogout(serverDeactivate);
        expect(logoutResult.hadSubscription).toBe(true);
        expect(logoutResult.endpointHash).toBe(hashPushEndpoint(mockEndpoint));
        expect(logoutResult.unsubscribedLocally).toBe(true);
        expect(serverDeactivate).toHaveBeenCalledWith({
          endpointHash: hashPushEndpoint(mockEndpoint),
        });
        expect(unsubscribeMock).toHaveBeenCalledTimes(1);

        // Even if server deactivation throws, local unsubscribe still succeeds cleanly
        const failingDeactivate = vi.fn().mockRejectedValue(new Error('network down'));
        const resilientResult = await cleanupCurrentDevicePushOnLogout(failingDeactivate);
        expect(resilientResult.unsubscribedLocally).toBe(true);

        // Account switch helper unsubscribes locally
        const switched = await cleanupCurrentDevicePushOnAccountSwitch();
        expect(switched).toBe(true);
      } finally {
        if (originalWindow === undefined) {
          delete (globalThis as any).window;
        } else {
          Object.defineProperty(globalThis, 'window', {
            value: originalWindow,
            configurable: true,
            writable: true,
          });
        }
        if (originalNavigator === undefined) {
          delete (globalThis as any).navigator;
        } else {
          Object.defineProperty(globalThis, 'navigator', {
            value: originalNavigator,
            configurable: true,
            writable: true,
          });
        }
      }
    });
  });
});
