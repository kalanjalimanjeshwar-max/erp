import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { envSchema } from '../../src/server/config/env.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService, SESSION_COOKIE_NAME } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import {
  PushSubscriptionController,
  resetPushRateLimitersForTesting,
} from '../../src/server/controllers/push-subscription.controller.js';
import {
  PushSubscriptionCryptoService,
  hashPushEndpoint,
} from '../../src/server/security/push-subscription-crypto.service.js';
import {
  PushHttpsTransport,
  PushTransportError,
} from '../../src/server/security/push-https-transport.js';
import {
  WebPushDeliveryService,
  buildTestPushPayload,
  isPushTestModeEnabled,
} from '../../src/server/services/web-push-delivery.service.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';

const SUPER_ADMIN_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0';
const ADMIN_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const VICE_ADMIN_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const EMPLOYEE_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const ADMIN_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

const VALID_PG_URL = 'postgresql://erp_user:strongpass@localhost:5432/core_erp?schema=public';
const VALID_SESSION_SECRET = '9f4c2a1b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b';
const VALID_BANK_KEY = 'a'.repeat(64);
const TEST_PUSH_ENC_KEY = 'd4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3';
const TEST_VAPID_SUBJECT = 'mailto:security@coreerp-test.org';

function generateP256Keypair(): { publicKey: string; privateKey: string } {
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

const TEST_VAPID_PAIR = generateP256Keypair();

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

function makeEncryptedSubRow(params: {
  id?: string;
  companyId: string;
  userId: string;
  endpoint: string;
  isActive?: boolean;
  consecutiveFailures?: number;
}): StoredSubRow {
  const p256dh = generateP256Keypair().publicKey;
  const auth = crypto.randomBytes(16).toString('base64url');
  const encrypted = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
    endpoint: params.endpoint,
    p256dh,
    auth,
  });
  const now = new Date();
  return {
    id: params.id ?? crypto.randomUUID(),
    companyId: params.companyId,
    userId: params.userId,
    endpointHash: encrypted.endpointHash,
    endpoint: encrypted.endpoint,
    p256dhEncrypted: encrypted.p256dhEncrypted,
    authEncrypted: encrypted.authEncrypted,
    encryptionKeyVersion: encrypted.encryptionKeyVersion,
    deviceLabel: 'Test Device',
    platform: 'desktop-web',
    isActive: params.isActive ?? true,
    consecutiveFailures: params.consecutiveFailures ?? 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureStatus: null,
    revokedAt: null,
    revokedReason: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createTestPushMockDb() {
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
    }
  >([
    [
      SUPER_ADMIN_A_ID,
      {
        id: SUPER_ADMIN_A_ID,
        companyId: COMPANY_A_ID,
        email: 'superadmin@companya.org',
        fullName: 'Super Admin A',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    ],
    [
      ADMIN_A_ID,
      {
        id: ADMIN_A_ID,
        companyId: COMPANY_A_ID,
        email: 'admin@companya.org',
        fullName: 'Admin A',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    ],
    [
      VICE_ADMIN_A_ID,
      {
        id: VICE_ADMIN_A_ID,
        companyId: COMPANY_A_ID,
        email: 'vice@companya.org',
        fullName: 'Vice Admin A',
        role: 'VICE_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    ],
    [
      EMPLOYEE_A_ID,
      {
        id: EMPLOYEE_A_ID,
        companyId: COMPANY_A_ID,
        email: 'emp@companya.org',
        fullName: 'Employee A',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
      },
    ],
    [
      ADMIN_B_ID,
      {
        id: ADMIN_B_ID,
        companyId: COMPANY_B_ID,
        email: 'admin@companyb.org',
        fullName: 'Admin B',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    ],
  ]);

  const subsById = new Map<string, StoredSubRow>();
  const auditLogs: Array<Record<string, unknown>> = [];

  // Non-push business delegates to prove ZERO business DB writes occur
  const notification = {
    create: vi.fn(async () => ({ id: 'should-never-be-called' })),
    createMany: vi.fn(async () => ({ count: 0 })),
    update: vi.fn(async () => ({})),
  };
  const attendance = {
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
    upsert: vi.fn(async () => ({})),
  };
  const rawPunchLog = {
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  };
  const payrollPeriod = {
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  };
  const journalEntry = {
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  };
  const employee = {
    create: vi.fn(async () => ({})),
    update: vi.fn(async () => ({})),
  };

  const mockClient: any = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
    },
    pushSubscription: {
      findMany: vi.fn(async ({ where }: { where: Record<string, any> }) => {
        const rows: StoredSubRow[] = [];
        for (const row of subsById.values()) {
          if (where.companyId !== undefined && row.companyId !== where.companyId) continue;
          if (where.userId !== undefined && row.userId !== where.userId) continue;
          if (where.isActive !== undefined && row.isActive !== where.isActive) continue;
          rows.push(row);
        }
        return rows;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, any>; data: Record<string, any> }) => {
        let count = 0;
        const now = new Date();
        for (const [id, row] of subsById.entries()) {
          if (where.id !== undefined && row.id !== where.id) continue;
          if (where.companyId !== undefined && row.companyId !== where.companyId) continue;
          if (where.userId !== undefined && row.userId !== where.userId) continue;
          if (where.isActive !== undefined && row.isActive !== where.isActive) continue;
          const next = { ...row, updatedAt: now } as StoredSubRow;
          for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && 'increment' in v) {
              (next as any)[k] = Number((next as any)[k] || 0) + Number((v as any).increment);
            } else {
              (next as any)[k] = v;
            }
          }
          subsById.set(id, next);
          count += 1;
        }
        return { count };
      }),
    },
    auditLog: {
      create: vi.fn(async ({ data }: any) => {
        auditLogs.push(data);
        return { id: crypto.randomUUID(), ...data };
      }),
    },
    notification,
    attendance,
    rawPunchLog,
    payrollPeriod,
    journalEntry,
    employee,
  };

  return {
    users,
    subsById,
    auditLogs,
    mockClient,
    businessMocks: {
      notification,
      attendance,
      rawPunchLog,
      payrollPeriod,
      journalEntry,
      employee,
    },
  };
}

function mintTokenFor(user: {
  id: string;
  companyId: string;
  email: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
  tokenVersion: number;
  isPreview?: boolean;
}): string {
  return AuthService.generateSessionToken({
    userId: user.id,
    companyId: user.companyId,
    email: user.email,
    role: user.role,
    tokenVersion: user.tokenVersion,
    ...(user.isPreview ? { isPreview: true } : {}),
  });
}

describe('CoreERP — Secure Cross-Platform Web Push Test System', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    resetPushRateLimitersForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    WebPushDeliveryService.resetDeliveryQueueForTesting();

    process.env.NODE_ENV = 'test';
    process.env.SESSION_SECRET = VALID_SESSION_SECRET;
    process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
    process.env.PUSH_TEST_ENDPOINT_ENABLED = 'true';
    process.env.VAPID_PUBLIC_KEY = TEST_VAPID_PAIR.publicKey;
    process.env.VAPID_PRIVATE_KEY = TEST_VAPID_PAIR.privateKey;
    process.env.VAPID_SUBJECT = TEST_VAPID_SUBJECT;
    process.env.PUSH_ENCRYPTION_KEY = TEST_PUSH_ENC_KEY;
    process.env.PUSH_ACTIVE_KEY_ID = 'k1';

    PushSubscriptionCryptoService.init(TEST_PUSH_ENC_KEY, {}, 'k1');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetPushRateLimitersForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    WebPushDeliveryService.resetDeliveryQueueForTesting();

    for (const key of [
      'NODE_ENV',
      'SESSION_SECRET',
      'PUSH_NOTIFICATIONS_ENABLED',
      'PUSH_TEST_ENDPOINT_ENABLED',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
      'PUSH_ENCRYPTION_KEY',
      'PUSH_ACTIVE_KEY_ID',
    ]) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  function setupAppWithDb(db: ReturnType<typeof createTestPushMockDb>, transportImpl?: PushHttpsTransport) {
    const app = createApp();
    app.locals.prismaClient = db.mockClient;
    if (transportImpl) {
      app.locals.pushTransport = transportImpl;
    }

    vi.spyOn(prisma.user, 'findUnique').mockImplementation(((args: any) =>
      db.mockClient.user.findUnique(args)
    ) as any);

    vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({} as never);
    return app;
  }

  describe('1. Environment validation & absolute production lockout', () => {
    it('defaults PUSH_TEST_ENDPOINT_ENABLED to "false" and permits development/test when explicitly enabled', () => {
      const defaultRes = envSchema.safeParse({
        NODE_ENV: 'development',
        DATABASE_URL: VALID_PG_URL,
      });
      expect(defaultRes.success).toBe(true);
      if (defaultRes.success) {
        expect(defaultRes.data.PUSH_TEST_ENDPOINT_ENABLED).toBe('false');
      }

      const devEnabled = envSchema.safeParse({
        NODE_ENV: 'development',
        DATABASE_URL: VALID_PG_URL,
        PUSH_TEST_ENDPOINT_ENABLED: 'true',
      });
      expect(devEnabled.success).toBe(true);

      const testEnabled = envSchema.safeParse({
        NODE_ENV: 'test',
        COREERP_INTEGRATION_TEST_MODE: 'true',
        TEST_DATABASE_URL: 'postgresql://u:p@localhost:5434/core_erp_integration_test',
        PUSH_TEST_ENDPOINT_ENABLED: 'true',
      });
      expect(testEnabled.success).toBe(true);
    });

    it('rejects PUSH_TEST_ENDPOINT_ENABLED="true" in production at startup config validation AND fails closed at runtime', () => {
      const prodAttempt = envSchema.safeParse({
        NODE_ENV: 'production',
        DATABASE_URL: VALID_PG_URL,
        SESSION_SECRET: VALID_SESSION_SECRET,
        BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
        PUSH_NOTIFICATIONS_ENABLED: 'true',
        VAPID_PUBLIC_KEY: TEST_VAPID_PAIR.publicKey,
        VAPID_PRIVATE_KEY: TEST_VAPID_PAIR.privateKey,
        VAPID_SUBJECT: TEST_VAPID_SUBJECT,
        PUSH_ENCRYPTION_KEY: TEST_PUSH_ENC_KEY,
        PUSH_TEST_ENDPOINT_ENABLED: 'true',
      });
      expect(prodAttempt.success).toBe(false);
      if (!prodAttempt.success) {
        expect(prodAttempt.error.issues.map((i) => i.path.join('.'))).toContain(
          'PUSH_TEST_ENDPOINT_ENABLED'
        );
      }

      // Runtime helper also fails closed even if both NODE_ENV=production & flag=true
      process.env.NODE_ENV = 'production';
      process.env.PUSH_TEST_ENDPOINT_ENABLED = 'true';
      expect(isPushTestModeEnabled()).toBe(false);

      // Unknown / custom NODE_ENV also fails closed
      process.env.NODE_ENV = 'staging';
      expect(isPushTestModeEnabled()).toBe(false);

      // Explicit development / test allows only when PUSH_TEST_ENDPOINT_ENABLED === 'true'
      process.env.NODE_ENV = 'development';
      expect(isPushTestModeEnabled()).toBe(true);
      process.env.PUSH_TEST_ENDPOINT_ENABLED = 'false';
      expect(isPushTestModeEnabled()).toBe(false);
    });
  });

  describe('2. Authorization, authentication, preview, and environment enforcement on HTTP routes', () => {
    it('allows ADMIN to send test push to own active subscription with valid RFC 8291 ciphertext & VAPID auth, and writes zero business tables', async () => {
      const db = createTestPushMockDb();
      const adminEndpoint = 'https://fcm.googleapis.com/fcm/send/admin-device-1';
      const empEndpoint = 'https://fcm.googleapis.com/fcm/send/emp-device-1';
      const otherCompanyEndpoint = 'https://fcm.googleapis.com/fcm/send/company-b-device-1';

      const adminSub = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: ADMIN_A_ID,
        endpoint: adminEndpoint,
      });
      const empSub = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: EMPLOYEE_A_ID,
        endpoint: empEndpoint,
      });
      const otherCompanySub = makeEncryptedSubRow({
        companyId: COMPANY_B_ID,
        userId: ADMIN_B_ID,
        endpoint: otherCompanyEndpoint,
      });
      db.subsById.set(adminSub.id, adminSub);
      db.subsById.set(empSub.id, empSub);
      db.subsById.set(otherCompanySub.id, otherCompanySub);

      const postCalls: Array<{ endpoint: string; headers: Record<string, string>; body: Buffer }> = [];
      const mockTransport = {
        post: vi.fn(async (req: { endpoint: string; headers: Record<string, string>; body: Buffer }) => {
          postCalls.push(req);
          return { statusCode: 201, retryAfterSeconds: null };
        }),
      } as unknown as PushHttpsTransport;

      const app = setupAppWithDb(db, mockTransport);
      const adminUser = db.users.get(ADMIN_A_ID)!;
      const token = mintTokenFor(adminUser);

      // Config reports testPushEnabled: true ONLY to ADMIN / SUPER_ADMIN in allowed non-prod mode
      const configRes = await request(app)
        .get('/api/notifications/push/config')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
      expect(configRes.status).toBe(200);
      expect(configRes.body.enabled).toBe(true);
      expect(configRes.body.testPushEnabled).toBe(true);
      expect(JSON.stringify(configRes.body)).not.toContain(TEST_VAPID_PAIR.privateKey);
      expect(JSON.stringify(configRes.body)).not.toContain(TEST_PUSH_ENC_KEY);

      const res = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.dispatched).toBe(true);
      expect(res.body.attemptedCount).toBe(1);
      expect(res.body.deliveredCount).toBe(1);
      expect(res.body.failedCount).toBe(0);
      expect(res.body.deactivatedCount).toBe(0);

      // Strictly delivered ONLY to Admin A's own device (never Employee A or Company B Admin)
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0].endpoint).toBe(adminEndpoint);
      expect(postCalls[0].headers['Content-Encoding']).toBe('aes128gcm');
      expect(postCalls[0].headers.Authorization).toMatch(/^vapid t=.+, k=.+$/);
      expect(postCalls[0].body.length).toBeGreaterThan(20);

      // Response and AuditLog never leak raw endpoint, p256dh, auth, or VAPID private key
      const serialized = JSON.stringify({ res: res.body, auditLogs: db.auditLogs });
      expect(serialized).not.toContain(adminEndpoint);
      expect(serialized).not.toContain(TEST_VAPID_PAIR.privateKey);
      expect(serialized).not.toContain(TEST_PUSH_ENC_KEY);

      // Zero business / permanent notification DB writes
      expect(db.businessMocks.notification.create).not.toHaveBeenCalled();
      expect(db.businessMocks.notification.createMany).not.toHaveBeenCalled();
      expect(db.businessMocks.attendance.create).not.toHaveBeenCalled();
      expect(db.businessMocks.attendance.update).not.toHaveBeenCalled();
      expect(db.businessMocks.rawPunchLog.create).not.toHaveBeenCalled();
      expect(db.businessMocks.payrollPeriod.create).not.toHaveBeenCalled();
      expect(db.businessMocks.journalEntry.create).not.toHaveBeenCalled();
      expect(db.businessMocks.employee.create).not.toHaveBeenCalled();
    });

    it('allows SUPER_ADMIN test delivery across multiple active devices for the same user', async () => {
      const db = createTestPushMockDb();
      const dev1 = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: SUPER_ADMIN_A_ID,
        endpoint: 'https://fcm.googleapis.com/fcm/send/sa-phone',
      });
      const dev2 = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: SUPER_ADMIN_A_ID,
        endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/sa-laptop',
      });
      const inactiveDev3 = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: SUPER_ADMIN_A_ID,
        endpoint: 'https://fcm.googleapis.com/fcm/send/sa-old-revoked',
        isActive: false,
      });
      db.subsById.set(dev1.id, dev1);
      db.subsById.set(dev2.id, dev2);
      db.subsById.set(inactiveDev3.id, inactiveDev3);

      const deliveredTo: string[] = [];
      const mockTransport = {
        post: vi.fn(async (req: { endpoint: string }) => {
          deliveredTo.push(req.endpoint);
          return { statusCode: 201, retryAfterSeconds: null };
        }),
      } as unknown as PushHttpsTransport;

      const app = setupAppWithDb(db, mockTransport);
      const token = mintTokenFor(db.users.get(SUPER_ADMIN_A_ID)!);

      const res = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.dispatched).toBe(true);
      expect(res.body.attemptedCount).toBe(2);
      expect(res.body.deliveredCount).toBe(2);
      expect(deliveredTo).toEqual([
        'https://fcm.googleapis.com/fcm/send/sa-phone',
        'https://updates.push.services.mozilla.com/wpush/v2/sa-laptop',
      ]);
      expect(deliveredTo).not.toContain('https://fcm.googleapis.com/fcm/send/sa-old-revoked');
    });

    it('rejects EMPLOYEE and VICE_ADMIN requests (403) and hides testPushEnabled in config response', async () => {
      const db = createTestPushMockDb();
      const postSpy = vi.fn();
      const app = setupAppWithDb(db, { post: postSpy } as unknown as PushHttpsTransport);

      for (const userId of [EMPLOYEE_A_ID, VICE_ADMIN_A_ID]) {
        const user = db.users.get(userId)!;
        const token = mintTokenFor(user);

        const configRes = await request(app)
          .get('/api/notifications/push/config')
          .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
        expect(configRes.status).toBe(200);
        expect(Boolean(configRes.body.testPushEnabled)).toBe(false);

        const res = await request(app)
          .post('/api/notifications/push/test')
          .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
          .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
          .send({});
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }

      expect(postSpy).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated requests (401) and preview-mode sessions (403)', async () => {
      const db = createTestPushMockDb();
      const postSpy = vi.fn();
      const app = setupAppWithDb(db, { post: postSpy } as unknown as PushHttpsTransport);

      const unauthRes = await request(app)
        .post('/api/notifications/push/test')
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(unauthRes.status).toBe(401);

      const previewActor: AuthUser = {
        id: 'preview-user',
        userId: 'preview-user',
        companyId: COMPANY_A_ID,
        email: 'preview@coreerp.local',
        fullName: 'Preview Admin',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 1,
        isPreview: true,
      };

      const statusMock = vi.fn();
      const jsonMock = vi.fn();
      const mockRes: any = {
        status: (code: number) => {
          statusMock(code);
          return { json: jsonMock };
        },
      };
      await PushSubscriptionController.sendTestPush(
        {
          user: previewActor,
          body: {},
          app: { locals: { prismaClient: db.mockClient } },
        } as any,
        mockRes
      );
      expect(statusMock).toHaveBeenCalledWith(403);
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: 'PREVIEW_MODE_READ_ONLY' }),
        })
      );

      await expect(
        WebPushDeliveryService.deliverTestPushForUser(previewActor, {
          prismaClient: db.mockClient,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'PREVIEW_MODE_READ_ONLY',
      });

      expect(postSpy).not.toHaveBeenCalled();
    });

    it('rejects requests when NODE_ENV=production EVEN IF PUSH_TEST_ENDPOINT_ENABLED=true, and when flag is false', async () => {
      const db = createTestPushMockDb();
      const postSpy = vi.fn();
      const app = setupAppWithDb(db, { post: postSpy } as unknown as PushHttpsTransport);
      const token = mintTokenFor(db.users.get(ADMIN_A_ID)!);

      vi.spyOn(RestoreReconcilerService, 'getReadinessStatus').mockReturnValue({
        enforced: true,
        ready: true,
        state: 'READY',
        checkedAt: new Date().toISOString(),
      } as any);

      // 1. Production with PUSH_TEST_ENDPOINT_ENABLED=true MUST still fail closed
      process.env.NODE_ENV = 'production';
      process.env.PUSH_TEST_ENDPOINT_ENABLED = 'true';

      const prodConfig = await request(app)
        .get('/api/notifications/push/config')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
      expect(prodConfig.status).toBe(200);
      expect(Boolean(prodConfig.body.testPushEnabled)).toBe(false);

      const prodTest = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(prodTest.status).toBe(403);
      expect(prodTest.body.error.code).toBe('PUSH_TEST_DISABLED');

      // 2. Development with PUSH_TEST_ENDPOINT_ENABLED=false MUST fail closed
      process.env.NODE_ENV = 'development';
      process.env.PUSH_TEST_ENDPOINT_ENABLED = 'false';

      const disabledConfig = await request(app)
        .get('/api/notifications/push/config')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
      expect(disabledConfig.status).toBe(200);
      expect(Boolean(disabledConfig.body.testPushEnabled)).toBe(false);

      const disabledTest = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(disabledTest.status).toBe(403);
      expect(disabledTest.body.error.code).toBe('PUSH_TEST_DISABLED');

      expect(postSpy).not.toHaveBeenCalled();
    });

    it('rejects arbitrary body parameters (400), deactivated users (401), and handles zero active subscriptions gracefully', async () => {
      const db = createTestPushMockDb();
      const postSpy = vi.fn();
      const app = setupAppWithDb(db, { post: postSpy } as unknown as PushHttpsTransport);
      const adminUser = db.users.get(ADMIN_A_ID)!;
      const token = mintTokenFor(adminUser);

      // Parameter tampering rejected
      const tamperRes = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({ targetUserId: EMPLOYEE_A_ID, companyId: COMPANY_B_ID });
      expect(tamperRes.status).toBe(400);
      expect(tamperRes.body.error.code).toBe('VALIDATION_ERROR');

      // No active subscriptions for admin
      const emptyRes = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body.dispatched).toBe(false);
      expect(emptyRes.body.attemptedCount).toBe(0);

      // Deactivated user rejected
      adminUser.isActive = false;
      const inactiveRes = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(inactiveRes.status).toBe(401);
      expect(postSpy).not.toHaveBeenCalled();
    });

    it('enforces rate limiting (429 with Retry-After) on repeated test push invocations', async () => {
      const db = createTestPushMockDb();
      const app = setupAppWithDb(db, {
        post: vi.fn(async () => ({ statusCode: 201, retryAfterSeconds: null })),
      } as unknown as PushHttpsTransport);
      const token = mintTokenFor(db.users.get(ADMIN_A_ID)!);

      for (let i = 0; i < 5; i += 1) {
        const res = await request(app)
          .post('/api/notifications/push/test')
          .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
          .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
          .send({});
        expect(res.status).toBe(200);
      }

      const throttled = await request(app)
        .post('/api/notifications/push/test')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`)
        .set('Host', 'erp.example.org')
        .set('Origin', 'http://erp.example.org')
        .set('X-Requested-With', 'CoreERP')
        .send({});
      expect(throttled.status).toBe(429);
      expect(throttled.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });
  });

  describe('3. Transport failure, stale deactivation, VAPID error, and Service Worker compatibility', () => {
    it('deactivates stale 410 Gone and security-violating subscriptions safely without leaking secrets', async () => {
      const db = createTestPushMockDb();
      const staleSub = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: ADMIN_A_ID,
        endpoint: 'https://fcm.googleapis.com/fcm/send/stale-410',
      });
      const ssrfSub = makeEncryptedSubRow({
        companyId: COMPANY_A_ID,
        userId: ADMIN_A_ID,
        endpoint: 'https://rebound.attacker.example/push',
      });
      db.subsById.set(staleSub.id, staleSub);
      db.subsById.set(ssrfSub.id, ssrfSub);

      const mockTransport = {
        post: vi.fn(async (req: { endpoint: string }) => {
          if (req.endpoint.includes('stale-410')) {
            return { statusCode: 410, retryAfterSeconds: null };
          }
          throw new PushTransportError({
            code: 'PUSH_TRANSPORT_PRIVATE_IP_BLOCKED',
            message: 'Blocked private IP rebinding',
            securityViolation: true,
            retryable: false,
          });
        }),
      } as unknown as PushHttpsTransport;

      const summary = await WebPushDeliveryService.deliverTestPushForUser(
        {
          id: ADMIN_A_ID,
          userId: ADMIN_A_ID,
          companyId: COMPANY_A_ID,
          email: 'admin@companya.org',
          fullName: 'Admin A',
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        { prismaClient: db.mockClient, transport: mockTransport, maxRetries: 0 }
      );

      expect(summary.dispatched).toBe(false);
      expect(summary.attemptedCount).toBe(2);
      expect(summary.deliveredCount).toBe(0);
      expect(summary.failedCount).toBe(2);
      expect(summary.deactivatedCount).toBe(2);

      expect(db.subsById.get(staleSub.id)?.isActive).toBe(false);
      expect(db.subsById.get(staleSub.id)?.revokedReason).toBe('PUSH_ENDPOINT_GONE_410');
      expect(db.subsById.get(ssrfSub.id)?.isActive).toBe(false);
      expect(db.subsById.get(ssrfSub.id)?.revokedReason).toBe('PUSH_TRANSPORT_PRIVATE_IP_BLOCKED');

      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain('stale-410');
      expect(serialized).not.toContain('rebound.attacker.example');
      expect(serialized).not.toContain(TEST_VAPID_PAIR.privateKey);
      expect(hashPushEndpoint('https://fcm.googleapis.com/fcm/send/stale-410')).toBe(
        staleSub.endpointHash
      );
    });

    it('rejects test push cleanly (503) when VAPID / push notifications are disabled on server', async () => {
      const db = createTestPushMockDb();
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'false';

      await expect(
        WebPushDeliveryService.deliverTestPushForUser(
          {
            id: ADMIN_A_ID,
            userId: ADMIN_A_ID,
            companyId: COMPANY_A_ID,
            email: 'admin@companya.org',
            fullName: 'Admin A',
            role: 'ADMIN',
            isActive: true,
            tokenVersion: 1,
          },
          { prismaClient: db.mockClient }
        )
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'PUSH_NOTIFICATIONS_DISABLED',
      });
    });

    it('produces a Service-Worker-compatible payload with safe title, body, tag, and internal /dashboard route', async () => {
      const payload = buildTestPushPayload(1_735_000_000_000);
      expect(payload).toEqual({
        type: 'PUSH_TEST',
        title: 'CoreERP Test Push',
        body: 'Test notification verified at 2024-12-24 00:26:40 UTC.',
        recordedAt: '2024-12-24T00:26:40.000Z',
        url: '/dashboard',
        tag: 'coreerp-test-push:1735000000000',
      });

      // Evaluate inside real public/sw.js listener sandbox
      const swCode = fs.readFileSync(path.resolve(process.cwd(), 'public', 'sw.js'), 'utf-8');
      const listeners = new Map<string, (e: any) => void>();
      const showNotification = vi.fn(async () => undefined);
      const openWindow = vi.fn(async () => null);

      const sandbox: Record<string, any> = {
        URL,
        Set,
        Map,
        Promise,
        location: { origin: 'https://erp.coreerp.test' },
        self: null as any,
        caches: { open: vi.fn(), keys: vi.fn(async () => []), delete: vi.fn(), match: vi.fn() },
        fetch: vi.fn(),
        clients: {
          claim: vi.fn(async () => undefined),
          matchAll: vi.fn(async () => []),
          openWindow,
        },
        registration: { showNotification },
        addEventListener: (event: string, fn: (e: any) => void) => listeners.set(event, fn),
      };
      sandbox.self = sandbox;
      vm.runInNewContext(swCode, sandbox);

      const waitPromises: Promise<unknown>[] = [];
      listeners.get('push')!({
        data: { json: () => payload },
        waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
      });
      await Promise.all(waitPromises);

      expect(showNotification).toHaveBeenCalledWith(
        'CoreERP Test Push',
        expect.objectContaining({
          body: 'Test notification verified at 2024-12-24 00:26:40 UTC.',
          tag: 'coreerp-test-push:1735000000000',
          data: expect.objectContaining({
            url: '/#/dashboard',
            tab: 'dashboard',
          }),
        })
      );

      const clickWait: Promise<unknown>[] = [];
      const firstCall = (showNotification as any).mock.calls[0] as [string, { data?: Record<string, unknown> }];
      const shownData = firstCall[1].data;
      listeners.get('notificationclick')!({
        notification: { close: vi.fn(), data: shownData },
        waitUntil: (p: Promise<unknown>) => clickWait.push(p),
      });
      await Promise.all(clickWait);
      expect(openWindow).toHaveBeenCalledWith('https://erp.coreerp.test/#/dashboard');
    });
  });
});
