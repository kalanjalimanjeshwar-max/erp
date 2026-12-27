import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { envSchema } from '../../src/server/config/env.js';
import {
  PushSubscriptionService,
  PushSubscriptionServiceError,
} from '../../src/server/services/push-subscription.service.js';
import {
  isValidUncompressedP256PublicKey,
  validatePushKeyMaterial,
} from '../../src/server/security/push-endpoint-validator.js';
import {
  PushSubscriptionCryptoError,
  PushSubscriptionCryptoService,
} from '../../src/server/security/push-subscription-crypto.service.js';
import {
  WebPushDeliveryService,
  type BiometricPushDispatchInput,
} from '../../src/server/services/web-push-delivery.service.js';
import {
  drainWebPushBeforeDbDisconnect,
  initializePushEncryptionAtStartup,
} from '../../server.js';
import type { AuthUser } from '../../src/shared/types.js';

const VALID_PG_URL = 'postgresql://erp_user:strongpass@localhost:5432/core_erp?schema=public';
const VALID_SESSION_SECRET = '9f4c2a1b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b';
const VALID_BANK_KEY = 'a'.repeat(64);
const VALID_PUSH_KEY = '1'.repeat(64);
const VALID_PUSH_HIST_KEY = '2'.repeat(64);
const VALID_SUBJECT = 'mailto:alerts@coreerp-staging.org';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function generateValidP256Pair(): {
  publicKey: string;
  privateKey: string;
  publicKeyBytes: Buffer;
} {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey(undefined, 'uncompressed');
  const priv = ecdh.getPrivateKey();
  const paddedPriv =
    priv.length === 32 ? priv : Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return {
    publicKey: pub.toString('base64url'),
    privateKey: paddedPriv.toString('base64url'),
    publicKeyBytes: pub,
  };
}

function makeActor(): AuthUser {
  return {
    id: USER_ID,
    userId: USER_ID,
    companyId: COMPANY_ID,
    email: 'employee@coreerp-staging.org',
    fullName: 'Test Employee',
    role: 'EMPLOYEE',
    isActive: true,
    isPreview: false,
  } as AuthUser;
}

describe('CoreERP Pre-Staging Production Readiness Fixes (F-MED-1, F-LOW-1, F-LOW-2, F-LOW-4)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    'NODE_ENV',
    'PUSH_NOTIFICATIONS_ENABLED',
    'VAPID_PUBLIC_KEY',
    'VAPID_PRIVATE_KEY',
    'VAPID_SUBJECT',
    'PUSH_ENCRYPTION_KEY',
    'PUSH_ACTIVE_KEY_ID',
    'PUSH_HISTORICAL_KEYS',
  ];

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
    }
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    WebPushDeliveryService.resetDeliveryQueueForTesting();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    WebPushDeliveryService.resetDeliveryQueueForTesting();
    vi.restoreAllMocks();
  });

  describe('F-MED-1: VAPID Keypair Consistency at Startup and Client Config Path', () => {
    it('fails fast in envSchema when VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY', () => {
      const pairA = generateValidP256Pair();
      const pairB = generateValidP256Pair();

      const mismatched = envSchema.safeParse({
        NODE_ENV: 'production',
        DATABASE_URL: VALID_PG_URL,
        SESSION_SECRET: VALID_SESSION_SECRET,
        BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
        PUSH_NOTIFICATIONS_ENABLED: 'true',
        VAPID_PUBLIC_KEY: pairA.publicKey,
        VAPID_PRIVATE_KEY: pairB.privateKey,
        VAPID_SUBJECT: VALID_SUBJECT,
        PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
      });

      expect(mismatched.success).toBe(false);
      if (!mismatched.success) {
        const pubIssue = mismatched.error.issues.find((i) => i.path.join('.') === 'VAPID_PUBLIC_KEY');
        expect(pubIssue).toBeDefined();
        expect(pubIssue?.message).toMatch(/does not match VAPID_PRIVATE_KEY/i);
      }
    });

    it('fails fast in envSchema for invalid P-256 private scalar (all-zero or >= curve order)', () => {
      const pair = generateValidP256Pair();
      const allZeroScalar = Buffer.alloc(32, 0x00).toString('base64url');
      const overOrderScalar = Buffer.alloc(32, 0xff).toString('base64url');

      for (const badPriv of [allZeroScalar, overOrderScalar]) {
        const res = envSchema.safeParse({
          NODE_ENV: 'development',
          DATABASE_URL: VALID_PG_URL,
          PUSH_NOTIFICATIONS_ENABLED: 'true',
          VAPID_PUBLIC_KEY: pair.publicKey,
          VAPID_PRIVATE_KEY: badPriv,
          VAPID_SUBJECT: VALID_SUBJECT,
        });
        expect(res.success).toBe(false);
        if (!res.success) {
          expect(res.error.issues.map((i) => i.path.join('.'))).toContain('VAPID_PRIVATE_KEY');
        }
      }
    });

    it('accepts a mathematically matching P-256 VAPID key pair in envSchema', () => {
      const pair = generateValidP256Pair();
      const res = envSchema.safeParse({
        NODE_ENV: 'production',
        DATABASE_URL: VALID_PG_URL,
        SESSION_SECRET: VALID_SESSION_SECRET,
        BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
        PUSH_NOTIFICATIONS_ENABLED: 'true',
        VAPID_PUBLIC_KEY: pair.publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
        VAPID_SUBJECT: VALID_SUBJECT,
        PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
      });
      expect(res.success).toBe(true);
    });

    it('reports push as disabled in getClientConfig() and refuses registration when VAPID keys mismatch', async () => {
      const pairA = generateValidP256Pair();
      const pairB = generateValidP256Pair();
      const subscriberKeys = generateValidP256Pair();

      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = pairA.publicKey;
      process.env.VAPID_PRIVATE_KEY = pairB.privateKey;
      process.env.VAPID_SUBJECT = VALID_SUBJECT;

      const config = PushSubscriptionService.getClientConfig();
      expect(config.enabled).toBe(false);
      expect(config.vapidPublicKey).toBeNull();

      // Registration must refuse (503 PUSH_NOTIFICATIONS_DISABLED) instead of silently accepting
      const dnsSpy = vi.fn();
      await expect(
        PushSubscriptionService.registerSubscription(
          makeActor(),
          {
            endpoint: 'https://fcm.googleapis.com/fcm/send/sub-mismatch-test',
            keys: {
              p256dh: subscriberKeys.publicKey,
              auth: crypto.randomBytes(16).toString('base64url'),
            },
          },
          { dnsLookupFn: dnsSpy }
        )
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'PUSH_NOTIFICATIONS_DISABLED',
      } satisfies Partial<PushSubscriptionServiceError>);
      expect(dnsSpy).not.toHaveBeenCalled();

      // Now configure matching pair: getClientConfig reports enabled with public key
      process.env.VAPID_PRIVATE_KEY = pairA.privateKey;
      const validConfig = PushSubscriptionService.getClientConfig();
      expect(validConfig.enabled).toBe(true);
      expect(validConfig.vapidPublicKey).toBe(pairA.publicKey);
    });
  });

  describe('F-LOW-2: P-256 Curve Membership Validation for p256dh at Registration', () => {
    it('accepts valid P-256 curve points and rejects off-curve or out-of-field 65-byte 0x04 keys', () => {
      const validPair = generateValidP256Pair();
      const validAuth = crypto.randomBytes(16).toString('base64url');

      expect(isValidUncompressedP256PublicKey(validPair.publicKeyBytes)).toBe(true);
      expect(validatePushKeyMaterial(validPair.publicKey, validAuth).valid).toBe(true);

      // 1. All-zero coordinates with 0x04 prefix
      const zeroPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x00)]);
      expect(isValidUncompressedP256PublicKey(zeroPoint)).toBe(false);
      const resZero = validatePushKeyMaterial(zeroPoint.toString('base64url'), validAuth);
      expect(resZero.valid).toBe(false);
      if ('code' in resZero) {
        expect(resZero.code).toBe('INVALID_PUSH_KEYS');
      }

      // 2. Coordinates >= P-256 prime p (all 0xff)
      const overflowPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)]);
      expect(isValidUncompressedP256PublicKey(overflowPoint)).toBe(false);
      expect(validatePushKeyMaterial(overflowPoint.toString('base64url'), validAuth).valid).toBe(
        false
      );

      // 3. Valid point mutated by flipping 1 bit in y coordinate (off-curve)
      const mutated = Buffer.from(validPair.publicKeyBytes);
      mutated[64] ^= 0x01;
      expect(isValidUncompressedP256PublicKey(mutated)).toBe(false);
      const resMutated = validatePushKeyMaterial(mutated.toString('base64url'), validAuth);
      expect(resMutated.valid).toBe(false);
      if ('code' in resMutated) {
        expect(resMutated.code).toBe('INVALID_PUSH_KEYS');
        expect(resMutated.message).toMatch(/P-256 elliptic curve/i);
      }

      // 4. Synthetic 0x04 || 0x22*64 dummy bytes
      const dummyBytes = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x22)]);
      expect(isValidUncompressedP256PublicKey(dummyBytes)).toBe(false);
      expect(validatePushKeyMaterial(dummyBytes.toString('base64url'), validAuth).valid).toBe(false);
    });

    it('rejects off-curve p256dh in PushSubscriptionService.registerSubscription BEFORE DNS lookup or DB access', async () => {
      const vapid = generateValidP256Pair();
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
      process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
      process.env.VAPID_SUBJECT = VALID_SUBJECT;

      const offCurveP256dh = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x22)]).toString(
        'base64url'
      );
      const dnsSpy = vi.fn();

      await expect(
        PushSubscriptionService.registerSubscription(
          makeActor(),
          {
            endpoint: 'https://fcm.googleapis.com/fcm/send/sub-offcurve-test',
            keys: {
              p256dh: offCurveP256dh,
              auth: crypto.randomBytes(16).toString('base64url'),
            },
          },
          { dnsLookupFn: dnsSpy }
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_PUSH_KEYS',
      });

      expect(dnsSpy).not.toHaveBeenCalled();
    });
  });

  describe('F-LOW-1: WebPushDeliveryService.drainForShutdown & server.ts Shutdown Integration', () => {
    function makeDispatchInput(notificationId: string): BiometricPushDispatchInput {
      return {
        companyId: COMPANY_ID,
        targetUserId: USER_ID,
        notificationId,
        notificationCreated: true,
        type: 'BIOMETRIC_CHECK_IN',
        title: 'Check-in',
        body: 'Check-in recorded at 09:00 AM',
        actionUrl: '/attendance',
        attendancePunchEventId: crypto.randomUUID(),
        workDate: '2026-12-27',
        punchTime: new Date(),
      };
    }

    it('returns immediately as drained when queue is empty and rejects new enqueues during shutdown', async () => {
      const vapid = generateValidP256Pair();
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
      process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
      process.env.VAPID_SUBJECT = VALID_SUBJECT;

      const res = await WebPushDeliveryService.drainForShutdown(5000);
      expect(res).toEqual({
        drained: true,
        timedOut: false,
        remainingPending: 0,
        remainingActive: 0,
      });

      const afterShutdown = WebPushDeliveryService.enqueueBiometricPushSafely(
        makeDispatchInput('notif-after-shutdown'),
        { prismaClient: { pushSubscription: { findMany: vi.fn() } } as any }
      );
      expect(afterShutdown).toEqual({
        queued: false,
        skippedReason: 'SERVER_SHUTTING_DOWN',
      });
    });

    it('drains in-flight and queued jobs cleanly before returning when they complete within timeout', async () => {
      const vapid = generateValidP256Pair();
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
      process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
      process.env.VAPID_SUBJECT = VALID_SUBJECT;

      WebPushDeliveryService.configureQueueLimitsForTesting({ maxConcurrentJobs: 1 });
      const completedOrder: string[] = [];

      const deliverSpy = vi
        .spyOn(WebPushDeliveryService, 'deliverBiometricPushForNotification')
        .mockImplementation(async (input) => {
          await new Promise((r) => setTimeout(r, 25));
          completedOrder.push(input.notificationId);
          return {
            dispatched: true,
            deliveredCount: 1,
            failedCount: 0,
            deactivatedCount: 0,
            results: [],
          };
        });

      const fakePrisma = { pushSubscription: { findMany: vi.fn() } } as any;
      expect(
        WebPushDeliveryService.enqueueBiometricPushSafely(makeDispatchInput('job-1'), {
          prismaClient: fakePrisma,
        }).queued
      ).toBe(true);
      expect(
        WebPushDeliveryService.enqueueBiometricPushSafely(makeDispatchInput('job-2'), {
          prismaClient: fakePrisma,
        }).queued
      ).toBe(true);

      const drainResult = await WebPushDeliveryService.drainForShutdown(2000);
      expect(drainResult).toEqual({
        drained: true,
        timedOut: false,
        remainingPending: 0,
        remainingActive: 0,
      });
      expect(completedOrder).toEqual(['job-1', 'job-2']);
      expect(deliverSpy).toHaveBeenCalledTimes(2);
    });

    it('bounds shutdown wait on stalled jobs, times out safely without throwing, and stops starting new queued jobs', async () => {
      const vapid = generateValidP256Pair();
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
      process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
      process.env.VAPID_SUBJECT = VALID_SUBJECT;

      WebPushDeliveryService.configureQueueLimitsForTesting({ maxConcurrentJobs: 1 });

      let releaseStalledJob: (() => void) | null = null;
      const startedJobs: string[] = [];

      vi.spyOn(WebPushDeliveryService, 'deliverBiometricPushForNotification').mockImplementation(
        async (input) => {
          startedJobs.push(input.notificationId);
          await new Promise<void>((resolve) => {
            releaseStalledJob = resolve;
          });
          return {
            dispatched: false,
            deliveredCount: 0,
            failedCount: 0,
            deactivatedCount: 0,
            results: [],
          };
        }
      );

      const fakePrisma = { pushSubscription: { findMany: vi.fn() } } as any;
      WebPushDeliveryService.enqueueBiometricPushSafely(makeDispatchInput('stalled-1'), {
        prismaClient: fakePrisma,
      });
      WebPushDeliveryService.enqueueBiometricPushSafely(makeDispatchInput('queued-2'), {
        prismaClient: fakePrisma,
      });

      const startMs = Date.now();
      const result = await WebPushDeliveryService.drainForShutdown(60);
      const elapsedMs = Date.now() - startMs;

      expect(result.drained).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.remainingActive).toBe(1);
      expect(result.remainingPending).toBe(1);
      expect(elapsedMs).toBeLessThan(500);

      // Even after stalled-1 settles post-timeout, queued-2 must NOT start post-timeout
      releaseStalledJob?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(startedJobs).toEqual(['stalled-1']);
    });

    it('server.ts drainWebPushBeforeDbDisconnect handles errors/timeouts safely and is wired before prisma.$disconnect()', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      // Error in drainFn must never throw or block shutdown
      const errResult = await drainWebPushBeforeDbDisconnect({
        timeoutMs: 100,
        drainFn: async () => {
          throw new Error('unexpected drain failure');
        },
      });
      expect(errResult.drained).toBe(false);

      // Hung drainFn is bounded by server.ts hard timeout guard
      const startMs = Date.now();
      const hungResult = await drainWebPushBeforeDbDisconnect({
        timeoutMs: 30,
        drainFn: () => new Promise(() => undefined),
      });
      expect(hungResult.timedOut).toBe(true);
      expect(Date.now() - startMs).toBeLessThan(1000);
      expect(warnSpy).toHaveBeenCalled();

      // Verify exact shutdown ordering in server.ts: drain runs strictly before prisma.$disconnect()
      const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
      const drainIdx = serverSource.indexOf('await drainWebPushBeforeDbDisconnect(');
      const disconnectIdx = serverSource.indexOf('await prisma.$disconnect()');
      expect(drainIdx).toBeGreaterThan(-1);
      expect(disconnectIdx).toBeGreaterThan(drainIdx);
    });
  });

  describe('F-LOW-4: Eager PushSubscriptionCryptoService Startup Initialization', () => {
    it('skips crypto initialization when PUSH_NOTIFICATIONS_ENABLED is false (preserving existing deployments)', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.PUSH_ENCRYPTION_KEY;

      const initSpy = vi.spyOn(PushSubscriptionCryptoService, 'init');
      const initialized = initializePushEncryptionAtStartup({
        PUSH_NOTIFICATIONS_ENABLED: 'false',
      });

      expect(initialized).toBe(false);
      expect(initSpy).not.toHaveBeenCalled();
    });

    it('eagerly initializes PushSubscriptionCryptoService at startup when push is enabled with valid keys', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      process.env.NODE_ENV = 'production';
      process.env.PUSH_ENCRYPTION_KEY = VALID_PUSH_KEY;
      process.env.PUSH_ACTIVE_KEY_ID = 'k2';
      process.env.PUSH_HISTORICAL_KEYS = JSON.stringify({ k1: VALID_PUSH_HIST_KEY });

      const initialized = initializePushEncryptionAtStartup({
        PUSH_NOTIFICATIONS_ENABLED: 'true',
      });

      expect(initialized).toBe(true);
      expect(PushSubscriptionCryptoService.getActiveKeyId()).toBe('k2');
      expect(PushSubscriptionCryptoService.getRegisteredKeyIds()).toEqual(['k2', 'k1']);

      // Logs must never contain raw encryption key material
      const loggedText = logSpy.mock.calls.flat().map(String).join(' ');
      expect(loggedText).not.toContain(VALID_PUSH_KEY);
      expect(loggedText).not.toContain(VALID_PUSH_HIST_KEY);
    });

    it('fails fast and logs sanitized error (zero key leakage) when encryption config is invalid at startup', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      // 1. Missing PUSH_ENCRYPTION_KEY in production
      process.env.NODE_ENV = 'production';
      delete process.env.PUSH_ENCRYPTION_KEY;
      delete process.env.PUSH_HISTORICAL_KEYS;

      expect(() =>
        initializePushEncryptionAtStartup({ PUSH_NOTIFICATIONS_ENABLED: 'true' })
      ).toThrowError(PushSubscriptionCryptoError);

      // 2. Malformed PUSH_ENCRYPTION_KEY (too short)
      const secretInvalidKey = 'deadbeef_malformed_secret_key_never_log';
      process.env.PUSH_ENCRYPTION_KEY = secretInvalidKey;
      expect(() =>
        initializePushEncryptionAtStartup({ PUSH_NOTIFICATIONS_ENABLED: 'true' })
      ).toThrowError(PushSubscriptionCryptoError);

      // 3. Invalid PUSH_HISTORICAL_KEYS JSON
      process.env.PUSH_ENCRYPTION_KEY = VALID_PUSH_KEY;
      process.env.PUSH_HISTORICAL_KEYS = '{not-json';
      expect(() =>
        initializePushEncryptionAtStartup({ PUSH_NOTIFICATIONS_ENABLED: 'true' })
      ).toThrowError(PushSubscriptionCryptoError);

      // Verify sanitized startup logs never contain raw key values
      const errorText = errSpy.mock.calls.flat().map(String).join(' ');
      expect(errorText).not.toContain(secretInvalidKey);
      expect(errorText).not.toContain(VALID_PUSH_KEY);
      expect(errorText).toContain('PUSH_CRYPTO_KEY_REQUIRED');
    });
  });
});
