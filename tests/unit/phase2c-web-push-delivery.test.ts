import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type https from 'node:https';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PushSubscriptionCryptoService,
  hashPushEndpoint,
} from '../../src/server/security/push-subscription-crypto.service.js';
import {
  type PushDnsLookupAddress,
  type PushDnsLookupFn,
} from '../../src/server/security/push-endpoint-validator.js';
import {
  PushHttpsTransport,
  PushTransportError,
  createPinnedSocketLookup,
} from '../../src/server/security/push-https-transport.js';
import {
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
} from '../../src/server/security/web-push-crypto.js';
import {
  WebPushDeliveryService,
  buildBiometricPushPayload,
  isBiometricEventFreshForPush,
  resolveActiveVapidCredentials,
  resolveBiometricPushMaxAgeMinutes,
  resolvePushTtlSeconds,
} from '../../src/server/services/web-push-delivery.service.js';
import { prisma } from '../../src/server/db/client.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';

const TEST_PUSH_ENC_KEY = '2222222222222222222222222222222222222222222222222222222222222222';
const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const USER_EMP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ADMIN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_SUPER_ADMIN_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_VICE_ADMIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const EMP_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DEVICE_ID = '99999999-9999-4999-8999-999999999999';
const RAW_PUNCH_ID = '77777777-7777-4777-8777-777777777777';
const ATT_PUNCH_EVENT_ID = '88888888-8888-4888-8888-888888888888';

function generateP256Keypair(): {
  publicKeyBase64Url: string;
  privateKeyBase64Url: string;
  ecdh: crypto.ECDH;
} {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey(undefined, 'uncompressed');
  const priv = ecdh.getPrivateKey();
  // Ensure 32-byte zero-padded private scalar
  const privPadded = priv.length === 32 ? priv : Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return {
    publicKeyBase64Url: pub.toString('base64url'),
    privateKeyBase64Url: privPadded.toString('base64url'),
    ecdh,
  };
}

/**
 * Simulates a browser User-Agent (Chrome/Safari/Firefox/Edge) decrypting an RFC 8291 + RFC 8188
 * `aes128gcm` HTTP body using the subscriber's private P-256 key and 16-byte auth secret.
 */
function decryptAes128GcmAsBrowser(
  wireBody: Buffer,
  uaEcdh: crypto.ECDH,
  authSecret: Buffer
): string {
  const salt = wireBody.subarray(0, 16);
  const recordSize = wireBody.readUInt32BE(16);
  const idLen = wireBody.readUInt8(20);
  expect(recordSize).toBe(4096);
  expect(idLen).toBe(65);

  const asPublic = wireBody.subarray(21, 21 + idLen);
  const uaPublic = uaEcdh.getPublicKey(undefined, 'uncompressed');
  const encryptedAndTag = wireBody.subarray(21 + idLen);
  const ciphertext = encryptedAndTag.subarray(0, encryptedAndTag.length - 16);
  const authTag = encryptedAndTag.subarray(encryptedAndTag.length - 16);

  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Trim optional trailing 0x00 padding and verify final-record 0x02 delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end).toString('utf8');
}

interface CapturedRequest {
  options: https.RequestOptions;
  body: Buffer;
  resolvedIp: string | null;
  resolvedFamily: number | null;
}

/**
 * Deterministic mock `https.request` factory that ACTUALLY invokes the supplied socket `lookup`
 * hook (proving socket-level IP pinning runs on every dial!) and feeds synthetic HTTP responses
 * or socket errors without performing any real network traffic.
 */
function createMockHttpsRequest(
  handler: (
    captured: CapturedRequest,
    respond: (status: number, headers?: Record<string, string>, bodyChunks?: Buffer[]) => void,
    emitError: (err: Error & { code?: string }) => void,
    reqEmitter: EventEmitter
  ) => void
): {
  requestFn: typeof https.request;
  capturedRequests: CapturedRequest[];
} {
  const capturedRequests: CapturedRequest[] = [];

  const requestFn = ((options: https.RequestOptions, onResponse?: (res: IncomingMessage) => void) => {
    const reqEmitter = new EventEmitter() as EventEmitter & {
      write: (chunk: Buffer | string) => boolean;
      end: () => void;
      destroy: (err?: Error) => void;
      destroyed: boolean;
    };
    const bodyChunks: Buffer[] = [];
    reqEmitter.destroyed = false;
    reqEmitter.write = (chunk: Buffer | string) => {
      bodyChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      return true;
    };
    reqEmitter.destroy = (err?: Error) => {
      reqEmitter.destroyed = true;
      if (err) {
        queueMicrotask(() => reqEmitter.emit('error', err));
      }
    };
    reqEmitter.end = () => {
      const body = Buffer.concat(bodyChunks);
      const lookup = (options.lookup ??
        (options.agent as { options?: { lookup?: LookupFunction } } | undefined)?.options
          ?.lookup) as LookupFunction | undefined;
      const host = String(options.hostname || '');

      const finishWithLookup = (
        err: NodeJS.ErrnoException | null,
        address?: string | LookupAddress[],
        family?: number
      ) => {
        if (reqEmitter.destroyed) return;
        if (err) {
          reqEmitter.emit('error', err);
          return;
        }
        const resolvedIp = Array.isArray(address) ? address[0]?.address ?? null : address ?? null;
        const resolvedFamily = Array.isArray(address)
          ? address[0]?.family ?? null
          : family ?? null;

        const captured: CapturedRequest = {
          options,
          body,
          resolvedIp,
          resolvedFamily,
        };
        capturedRequests.push(captured);

        const respond = (
          statusCode: number,
          headers: Record<string, string> = {},
          chunks: Buffer[] = []
        ) => {
          if (reqEmitter.destroyed) return;
          const resEmitter = new EventEmitter() as EventEmitter & {
            statusCode: number;
            headers: Record<string, string>;
            destroy: () => void;
            destroyed: boolean;
          };
          resEmitter.statusCode = statusCode;
          resEmitter.headers = headers;
          resEmitter.destroyed = false;
          resEmitter.destroy = () => {
            resEmitter.destroyed = true;
          };

          if (onResponse) {
            onResponse(resEmitter as unknown as IncomingMessage);
          }

          queueMicrotask(() => {
            for (const c of chunks) {
              if (resEmitter.destroyed) return;
              resEmitter.emit('data', c);
            }
            if (!resEmitter.destroyed) {
              resEmitter.emit('end');
            }
          });
        };

        const emitError = (netErr: Error & { code?: string }) => {
          if (!reqEmitter.destroyed) {
            reqEmitter.emit('error', netErr);
          }
        };

        handler(captured, respond, emitError, reqEmitter);
      };

      if (lookup) {
        lookup(host, { all: false }, finishWithLookup as Parameters<LookupFunction>[2]);
      } else {
        finishWithLookup(null, null as unknown as string, 0);
      }
    };

    return reqEmitter as unknown as ClientRequest;
  }) as unknown as typeof https.request;

  return { requestFn, capturedRequests };
}

function createInMemorySubStore(
  initialSubs: Array<{
    id: string;
    companyId: string;
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    isActive?: boolean;
    consecutiveFailures?: number;
  }>
) {
  const rows = new Map<
    string,
    {
      id: string;
      companyId: string;
      userId: string;
      endpointHash: string;
      endpoint: string;
      p256dhEncrypted: string;
      authEncrypted: string;
      encryptionKeyVersion: string;
      isActive: boolean;
      consecutiveFailures: number;
      lastSuccessAt: Date | null;
      lastFailureAt: Date | null;
      lastFailureStatus: number | null;
      revokedAt: Date | null;
      revokedReason: string | null;
      updatedAt: Date;
    }
  >();

  for (const s of initialSubs) {
    const enc = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
      endpoint: s.endpoint,
      p256dh: s.p256dh,
      auth: s.auth,
    });
    rows.set(s.id, {
      id: s.id,
      companyId: s.companyId,
      userId: s.userId,
      endpointHash: enc.endpointHash,
      endpoint: enc.endpoint,
      p256dhEncrypted: enc.p256dhEncrypted,
      authEncrypted: enc.authEncrypted,
      encryptionKeyVersion: enc.encryptionKeyVersion,
      isActive: s.isActive ?? true,
      consecutiveFailures: s.consecutiveFailures ?? 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastFailureStatus: null,
      revokedAt: null,
      revokedReason: null,
      updatedAt: new Date(),
    });
  }

  const auditLogs: Array<Record<string, unknown>> = [];

  const mockPrisma = {
    pushSubscription: {
      findMany: vi.fn(async (args: any) => {
        const w = args?.where ?? {};
        return Array.from(rows.values()).filter(
          (r) =>
            (w.companyId === undefined || r.companyId === w.companyId) &&
            (w.userId === undefined || r.userId === w.userId) &&
            (w.isActive === undefined || r.isActive === w.isActive)
        );
      }),
      updateMany: vi.fn(async (args: any) => {
        const w = args?.where ?? {};
        const d = args?.data ?? {};
        let count = 0;
        for (const r of rows.values()) {
          const match =
            (w.id === undefined || r.id === w.id) &&
            (w.companyId === undefined || r.companyId === w.companyId) &&
            (w.userId === undefined || r.userId === w.userId) &&
            (w.isActive === undefined || r.isActive === w.isActive);
          if (!match) continue;
          if (d.isActive !== undefined) r.isActive = d.isActive;
          if (d.revokedAt !== undefined) r.revokedAt = d.revokedAt;
          if (d.revokedReason !== undefined) r.revokedReason = d.revokedReason;
          if (d.lastSuccessAt !== undefined) r.lastSuccessAt = d.lastSuccessAt;
          if (d.lastFailureAt !== undefined) r.lastFailureAt = d.lastFailureAt;
          if (d.lastFailureStatus !== undefined) r.lastFailureStatus = d.lastFailureStatus;
          if (typeof d.consecutiveFailures === 'number') {
            r.consecutiveFailures = d.consecutiveFailures;
          } else if (d.consecutiveFailures?.increment) {
            r.consecutiveFailures += d.consecutiveFailures.increment;
          }
          count += 1;
        }
        return { count };
      }),
    },
    auditLog: {
      create: vi.fn(async (args: any) => {
        auditLogs.push(args.data);
        return { id: crypto.randomUUID(), ...args.data };
      }),
    },
  };

  return { rows, auditLogs, mockPrisma: mockPrisma as unknown as typeof prisma };
}

describe('CoreERP Phase 2C — Secure Web Push Delivery Engine', () => {
  const envKeys = [
    'PUSH_NOTIFICATIONS_ENABLED',
    'VAPID_PUBLIC_KEY',
    'VAPID_PRIVATE_KEY',
    'VAPID_SUBJECT',
    'PUSH_ENCRYPTION_KEY',
    'PUSH_ACTIVE_KEY_ID',
    'BIOMETRIC_PUSH_MAX_AGE_MINUTES',
    'PUSH_TTL_SECONDS',
    'PUSH_DELIVERY_TIMEOUT_MS',
    'HTTPS_PROXY',
    'HTTP_PROXY',
  ];
  const savedEnv: Record<string, string | undefined> = {};
  let vapidPair: ReturnType<typeof generateP256Keypair>;

  beforeEach(() => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
    }
    vapidPair = generateP256Keypair();
    process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
    process.env.VAPID_PUBLIC_KEY = vapidPair.publicKeyBase64Url;
    process.env.VAPID_PRIVATE_KEY = vapidPair.privateKeyBase64Url;
    process.env.VAPID_SUBJECT = 'mailto:alerts@coreerp.example.org';
    process.env.PUSH_ENCRYPTION_KEY = TEST_PUSH_ENC_KEY;
    process.env.PUSH_ACTIVE_KEY_ID = 'k1';
    delete process.env.BIOMETRIC_PUSH_MAX_AGE_MINUTES;
    delete process.env.PUSH_TTL_SECONDS;
    delete process.env.PUSH_DELIVERY_TIMEOUT_MS;
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;

    PushSubscriptionCryptoService.resetKeyRingForTesting();
    PushSubscriptionCryptoService.init(TEST_PUSH_ENC_KEY, {}, 'k1');
    WebPushDeliveryService.resetDeliveryQueueForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    WebPushDeliveryService.resetDeliveryQueueForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  describe('1. VAPID Configuration, Disabled Mode & RFC 8291/8292 Cryptography', () => {
    it('fails closed when disabled or VAPID keypair is missing/mismatched and generates verifiable ES256 VAPID JWTs', () => {
      expect(resolveActiveVapidCredentials()).not.toBeNull();
      expect(resolveBiometricPushMaxAgeMinutes()).toBe(30);
      expect(resolvePushTtlSeconds()).toBe(900);

      // Disabled flag
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'false';
      expect(resolveActiveVapidCredentials()).toBeNull();

      // Re-enable with mismatched public/private keypair
      process.env.PUSH_NOTIFICATIONS_ENABLED = 'true';
      const otherPair = generateP256Keypair();
      process.env.VAPID_PUBLIC_KEY = otherPair.publicKeyBase64Url;
      expect(resolveActiveVapidCredentials()).toBeNull();

      // Restore valid keypair & verify RFC 8292 ES256 JWT signature cryptographically
      process.env.VAPID_PUBLIC_KEY = vapidPair.publicKeyBase64Url;
      const nowMs = Date.parse('2026-12-27T09:05:00.000Z');
      const { authorization, jwt } = buildVapidAuthorizationHeader({
        audienceOrigin: 'https://fcm.googleapis.com/fcm/send/secret-token',
        credentials: {
          publicKey: vapidPair.publicKeyBase64Url,
          privateKey: vapidPair.privateKeyBase64Url,
          subject: 'mailto:alerts@coreerp.example.org',
        },
        nowMs,
      });

      expect(authorization).toBe(`vapid t=${jwt}, k=${vapidPair.publicKeyBase64Url}`);
      const [hB64, pB64, sigB64] = jwt.split('.');
      const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
      const claims = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
      expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
      expect(claims.aud).toBe('https://fcm.googleapis.com');
      expect(claims.sub).toBe('mailto:alerts@coreerp.example.org');
      expect(claims.exp - Math.floor(nowMs / 1000)).toBe(12 * 3600);

      // Verify ES256 IEEE-P1363 signature with VAPID public key
      const pubBytes = Buffer.from(vapidPair.publicKeyBase64Url, 'base64url');
      const pubKeyObj = crypto.createPublicKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: pubBytes.subarray(1, 33).toString('base64url'),
          y: pubBytes.subarray(33, 65).toString('base64url'),
        },
        format: 'jwk',
      });
      const verified = crypto.verify(
        'sha256',
        Buffer.from(`${hB64}.${pB64}`, 'utf8'),
        { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
        Buffer.from(sigB64, 'base64url')
      );
      expect(verified).toBe(true);
    });

    it('encrypts payloads per RFC 8291 (aes128gcm) so a standard browser UA decrypts the exact minimal biometric payload', () => {
      const browserKeys = generateP256Keypair();
      const authSecret = crypto.randomBytes(16);

      const payload = buildBiometricPushPayload({
        companyId: COMPANY_A_ID,
        targetUserId: USER_EMP_ID,
        notificationId: 'notif-1',
        notificationCreated: true,
        type: 'BIOMETRIC_CHECK_IN',
        title: 'Check-in',
        body: 'Recorded on 27 Dec 2026 at 09:04 AM',
        actionUrl: '/attendance',
        attendancePunchEventId: ATT_PUNCH_EVENT_ID,
        workDate: '2026-12-27',
        punchTime: new Date('2026-12-27T03:34:00.000Z'),
      });

      // Verify minimal safe payload shape (no templates, raw device data, or secrets)
      expect(Object.keys(payload).sort()).toEqual([
        'body',
        'notificationId',
        'recordedAt',
        'tag',
        'title',
        'type',
        'url',
        'workDate',
      ]);
      expect(payload.title).toBe('Check-in');
      expect(payload.url).toBe('/attendance');

      const encrypted = encryptWebPushPayload(JSON.stringify(payload), {
        p256dh: browserKeys.publicKeyBase64Url,
        auth: authSecret.toString('base64url'),
      });
      expect(encrypted.contentEncoding).toBe('aes128gcm');
      expect(encrypted.ciphertext.length).toBeLessThanOrEqual(4096);

      const decryptedJson = decryptAes128GcmAsBrowser(
        encrypted.ciphertext,
        browserKeys.ecdh,
        authSecret
      );
      expect(JSON.parse(decryptedJson)).toEqual(payload);

      // Oversized payloads are rejected fail-closed
      expect(() =>
        encryptWebPushPayload('x'.repeat(WEB_PUSH_MAX_PLAINTEXT_BYTES + 1), {
          p256dh: browserKeys.publicKeyBase64Url,
          auth: authSecret.toString('base64url'),
        })
      ).toThrow(/exceeds maximum allowed size/);
    });
  });

  describe('2. Hardened Outbound HTTPS Transport — Socket-Level IP Pinning, DNS Rebinding, TLS & Redirects', () => {
    it('pins the actual socket lookup to the validated public IP, preserves original hostname for TLS SNI/Host, and ignores HTTPS_PROXY', async () => {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:8888';
      process.env.HTTP_PROXY = 'http://127.0.0.1:8888';

      const dnsLookupFn: PushDnsLookupFn = vi.fn(async () => [
        { address: '142.250.190.46', family: 4 },
        { address: '2607:f8b0:4005:80b::200a', family: 6 },
      ]);

      const { requestFn, capturedRequests } = createMockHttpsRequest((_req, respond) => {
        respond(201);
      });

      const transport = new PushHttpsTransport({
        dnsLookupFn,
        requestFn,
        maxConcurrency: 4,
      });

      const res = await transport.post({
        endpoint: 'https://fcm.googleapis.com/fcm/send/pin-test-token',
        headers: { Authorization: 'vapid t=abc, k=def', TTL: '900' },
        body: Buffer.from('encrypted-bytes'),
      });

      expect(res.statusCode).toBe(201);
      expect(res.pinnedAddresses).toEqual(['142.250.190.46', '2607:f8b0:4005:80b::200a']);
      expect(capturedRequests).toHaveLength(1);

      const cap = capturedRequests[0];
      // Actual socket lookup handed ONLY the validated public IP directly to net.connect
      expect(cap.resolvedIp).toBe('142.250.190.46');
      expect(cap.resolvedFamily).toBe(4);
      // TLS SNI, certificate verification, Host header, and non-pooled agent preserved
      expect(cap.options.servername).toBe('fcm.googleapis.com');
      expect(cap.options.rejectUnauthorized).toBe(true);
      expect(cap.options.minVersion).toBe('TLSv1.2');
      expect((cap.options.headers as Record<string, string>).Host).toBe('fcm.googleapis.com');
      expect(cap.options.port).toBe(443);
      expect((cap.options.agent as { keepAlive?: boolean }).keepAlive).toBe(false);
    });

    it('blocks private/reserved IPv4 & IPv6 answers and DNS rebinding inside the socket lookup hook BEFORE any TCP connection', async () => {
      const unsafeDnsCases: PushDnsLookupAddress[][] = [
        [{ address: '127.0.0.1', family: 4 }],
        [{ address: '10.0.0.5', family: 4 }],
        [{ address: '169.254.169.254', family: 4 }],
        [{ address: '192.88.99.1', family: 4 }],
        [{ address: '::1', family: 6 }],
        [{ address: 'fe80::1', family: 6 }],
        [{ address: 'fc00::1', family: 6 }],
        [{ address: '::ffff:127.0.0.1', family: 6 }],
        [{ address: '64:ff9b:1::10.0.0.1', family: 6 }],
        [{ address: '2002:7f00:0001::', family: 6 }],
        [
          { address: '142.250.190.46', family: 4 },
          { address: '192.168.1.50', family: 4 },
        ],
      ];

      for (const dnsRecords of unsafeDnsCases) {
        const { requestFn, capturedRequests } = createMockHttpsRequest((_req, respond) => {
          respond(201);
        });
        const transport = new PushHttpsTransport({
          dnsLookupFn: async () => dnsRecords,
          requestFn,
        });

        await expect(
          transport.post({
            endpoint: 'https://rebinding.example.org/push/tok',
            headers: {},
            body: Buffer.from('x'),
          })
        ).rejects.toMatchObject({
          code: 'UNSAFE_PUSH_ENDPOINT_HOST',
          retryable: false,
          securityViolation: true,
        });

        // Zero TCP connection attempts reached the handler
        expect(capturedRequests).toHaveLength(0);
      }

      // Simulate DNS rebinding between delivery #1 (public IP) and delivery #2 (rebound to metadata IP)
      let callCount = 0;
      const rebindingDns: PushDnsLookupFn = async () => {
        callCount += 1;
        return callCount === 1
          ? [{ address: '142.250.190.46', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }];
      };
      const { requestFn, capturedRequests } = createMockHttpsRequest((_req, respond) => {
        respond(201);
      });
      const transport = new PushHttpsTransport({ dnsLookupFn: rebindingDns, requestFn });

      const first = await transport.post({
        endpoint: 'https://rebind-check.example.org/push/tok',
        headers: {},
        body: Buffer.from('first'),
      });
      expect(first.statusCode).toBe(201);
      expect(capturedRequests).toHaveLength(1);

      await expect(
        transport.post({
          endpoint: 'https://rebind-check.example.org/push/tok',
          headers: {},
          body: Buffer.from('second'),
        })
      ).rejects.toMatchObject({
        code: 'UNSAFE_PUSH_ENDPOINT_HOST',
        securityViolation: true,
      });
      // Second request never opened a socket
      expect(capturedRequests).toHaveLength(1);

      // Direct unit check on createPinnedSocketLookup with options.all = true (Happy Eyeballs)
      const pinnedAll = createPinnedSocketLookup({
        expectedHostname: 'web.push.apple.com',
        dnsTimeoutMs: 1000,
        dnsLookupFn: async () => [{ address: '2620:149:a44::10', family: 6 }],
      });
      const allResult = await new Promise<LookupAddress[]>((resolve, reject) => {
        pinnedAll('web.push.apple.com', { all: true }, (err, addrs) => {
          if (err) reject(err);
          else resolve(addrs as LookupAddress[]);
        });
      });
      expect(allResult).toEqual([{ address: '2620:149:a44::10', family: 6 }]);
    });

    it('rejects all HTTP 3xx redirects without ever following Location headers, rejects TLS identity mismatch, enforces timeouts, response cap, and bounded concurrency', async () => {
      const publicDns: PushDnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];

      // 1. HTTP 301 / 302 / 307 / 308 redirect rejection
      for (const status of [301, 302, 303, 307, 308]) {
        const { requestFn, capturedRequests } = createMockHttpsRequest((_req, respond) => {
          respond(status, { location: 'https://169.254.169.254/latest/meta-data/' });
        });
        const transport = new PushHttpsTransport({ dnsLookupFn: publicDns, requestFn });

        await expect(
          transport.post({
            endpoint: 'https://redirect.example.org/push/tok',
            headers: {},
            body: Buffer.from('payload'),
          })
        ).rejects.toMatchObject({
          code: 'PUSH_REDIRECT_BLOCKED',
          retryable: false,
          securityViolation: true,
          statusCode: status,
        });
        // Strictly 1 request made — Location was NEVER followed
        expect(capturedRequests).toHaveLength(1);
      }

      // 2. TLS certificate hostname verification failure
      const tlsMismatchMock = createMockHttpsRequest((_req, _respond, emitError) => {
        const err = new Error('Hostname/IP does not match certificate altnames') as Error & {
          code?: string;
        };
        err.code = 'ERR_TLS_CERT_ALTNAME_INVALID';
        emitError(err);
      });
      const tlsTransport = new PushHttpsTransport({
        dnsLookupFn: publicDns,
        requestFn: tlsMismatchMock.requestFn,
      });
      await expect(
        tlsTransport.post({
          endpoint: 'https://bad-cert.example.org/push/tok',
          headers: {},
          body: Buffer.from('payload'),
        })
      ).rejects.toMatchObject({
        code: 'PUSH_TLS_VERIFICATION_FAILED',
        retryable: false,
        securityViolation: true,
      });

      // 3. Socket connection timeout
      const connTimeoutMock = createMockHttpsRequest((_req, _respond, _emitError, reqEmitter) => {
        queueMicrotask(() => reqEmitter.emit('timeout'));
      });
      const timeoutTransport = new PushHttpsTransport({
        dnsLookupFn: publicDns,
        requestFn: connTimeoutMock.requestFn,
      });
      await expect(
        timeoutTransport.post({
          endpoint: 'https://timeout.example.org/push/tok',
          headers: {},
          body: Buffer.from('payload'),
        })
      ).rejects.toMatchObject({
        code: 'PUSH_CONNECTION_TIMEOUT',
        retryable: true,
      });

      // 4. Oversized response (> maxResponseBytes) rejected immediately
      const bigRespMock = createMockHttpsRequest((_req, respond) => {
        respond(200, {}, [Buffer.alloc(20 * 1024, 0x41)]);
      });
      const capTransport = new PushHttpsTransport({
        dnsLookupFn: publicDns,
        requestFn: bigRespMock.requestFn,
        maxResponseBytes: 16 * 1024,
      });
      await expect(
        capTransport.post({
          endpoint: 'https://oversized.example.org/push/tok',
          headers: {},
          body: Buffer.from('payload'),
        })
      ).rejects.toMatchObject({
        code: 'PUSH_RESPONSE_TOO_LARGE',
        retryable: false,
      });

      // 5. Bounded concurrency semaphore (maxConcurrency = 2 across 6 simultaneous requests)
      let inFlight = 0;
      let peakInFlight = 0;
      const slowConcurrentMock = createMockHttpsRequest((_req, respond) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        setTimeout(() => {
          inFlight -= 1;
          respond(201);
        }, 25);
      });
      const boundedTransport = new PushHttpsTransport({
        dnsLookupFn: publicDns,
        requestFn: slowConcurrentMock.requestFn,
        maxConcurrency: 2,
      });

      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          boundedTransport.post({
            endpoint: `https://fcm.googleapis.com/fcm/send/concurrent-${i}`,
            headers: {},
            body: Buffer.from('x'),
          })
        )
      );
      expect(results.every((r) => r.statusCode === 201)).toBe(true);
      expect(peakInFlight).toBeLessThanOrEqual(2);
    });
  });

  describe('3. Delivery Lifecycle — Multi-Device, 404/410 Deactivation, Retries, Stale Suppression & Zero Secret Logging', () => {
    it('delivers to multiple active devices, deactivates 404/410 devices without retries, never logs decrypted secrets, and enforces freshness & created === true', async () => {
      const dev1Keys = generateP256Keypair();
      const dev2Keys = generateP256Keypair();
      const dev3Keys = generateP256Keypair();
      const auth1 = crypto.randomBytes(16).toString('base64url');
      const auth2 = crypto.randomBytes(16).toString('base64url');
      const auth3 = crypto.randomBytes(16).toString('base64url');

      const ep1 = 'https://fcm.googleapis.com/fcm/send/SECRET_EP_DEV_1';
      const ep2 = 'https://web.push.apple.com/SECRET_EP_DEV_2_GONE';
      const ep3 = 'https://updates.push.services.mozilla.com/wpush/v2/SECRET_EP_DEV_3_404';

      const store = createInMemorySubStore([
        { id: 'sub-1', companyId: COMPANY_A_ID, userId: USER_EMP_ID, endpoint: ep1, p256dh: dev1Keys.publicKeyBase64Url, auth: auth1 },
        { id: 'sub-2', companyId: COMPANY_A_ID, userId: USER_EMP_ID, endpoint: ep2, p256dh: dev2Keys.publicKeyBase64Url, auth: auth2 },
        { id: 'sub-3', companyId: COMPANY_A_ID, userId: USER_EMP_ID, endpoint: ep3, p256dh: dev3Keys.publicKeyBase64Url, auth: auth3 },
      ]);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const publicDns: PushDnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];
      const { requestFn, capturedRequests } = createMockHttpsRequest((cap, respond) => {
        if (cap.options.path?.includes('DEV_2_GONE')) respond(410);
        else if (cap.options.path?.includes('DEV_3_404')) respond(404);
        else respond(201);
      });
      const transport = new PushHttpsTransport({ dnsLookupFn: publicDns, requestFn });

      const nowMs = Date.parse('2026-12-27T09:05:00.000Z');
      const freshPunchTime = new Date('2026-12-27T09:00:00.000Z'); // 5 min old (< 30 min default)

      // 1. Duplicate event (notificationCreated: false) -> suppressed immediately
      const dupRes = await WebPushDeliveryService.deliverBiometricPushForNotification(
        {
          companyId: COMPANY_A_ID,
          targetUserId: USER_EMP_ID,
          notificationId: 'notif-dup',
          notificationCreated: false,
          type: 'BIOMETRIC_CHECK_IN',
          title: 'Check-in',
          body: 'Recorded on 27 Dec 2026 at 09:00 AM',
          actionUrl: '/attendance',
          attendancePunchEventId: ATT_PUNCH_EVENT_ID,
          workDate: '2026-12-27',
          punchTime: freshPunchTime,
        },
        { prismaClient: store.mockPrisma, transport, nowMs }
      );
      expect(dupRes.dispatched).toBe(false);
      expect(dupRes.skippedReason).toBe('DUPLICATE_NOTIFICATION_SUPPRESSED');
      expect(capturedRequests).toHaveLength(0);

      // 2. Stale event (> 30 min default BIOMETRIC_PUSH_MAX_AGE_MINUTES) -> suppressed
      const stalePunchTime = new Date('2026-12-27T08:20:00.000Z'); // 45 min old
      expect(isBiometricEventFreshForPush({ punchTime: stalePunchTime, nowMs })).toBe(false);
      const staleRes = await WebPushDeliveryService.deliverBiometricPushForNotification(
        {
          companyId: COMPANY_A_ID,
          targetUserId: USER_EMP_ID,
          notificationId: 'notif-stale',
          notificationCreated: true,
          type: 'BIOMETRIC_CHECK_IN',
          title: 'Check-in',
          body: 'Recorded on 27 Dec 2026 at 08:20 AM',
          actionUrl: '/attendance',
          attendancePunchEventId: ATT_PUNCH_EVENT_ID,
          workDate: '2026-12-27',
          punchTime: stalePunchTime,
        },
        { prismaClient: store.mockPrisma, transport, nowMs }
      );
      expect(staleRes.dispatched).toBe(false);
      expect(staleRes.skippedReason).toBe('STALE_EVENT');
      expect(capturedRequests).toHaveLength(0);

      // 3. Fresh newly created notification -> delivers to all 3 devices
      const summary = await WebPushDeliveryService.deliverBiometricPushForNotification(
        {
          companyId: COMPANY_A_ID,
          targetUserId: USER_EMP_ID,
          notificationId: 'notif-fresh',
          notificationCreated: true,
          type: 'BIOMETRIC_CHECK_IN',
          title: 'Check-in',
          body: 'Recorded on 27 Dec 2026 at 09:00 AM',
          actionUrl: '/attendance',
          attendancePunchEventId: ATT_PUNCH_EVENT_ID,
          workDate: '2026-12-27',
          punchTime: freshPunchTime,
        },
        { prismaClient: store.mockPrisma, transport, nowMs, retryBaseMs: 0 }
      );

      expect(summary.dispatched).toBe(true);
      expect(summary.deliveredCount).toBe(1);
      expect(summary.deactivatedCount).toBe(2);
      expect(capturedRequests).toHaveLength(3); // Zero retries for 404/410

      // Device 1 remains active with lastSuccessAt recorded
      expect(store.rows.get('sub-1')!.isActive).toBe(true);
      expect(store.rows.get('sub-1')!.lastSuccessAt).toBeInstanceOf(Date);
      expect(store.rows.get('sub-1')!.consecutiveFailures).toBe(0);

      // Device 2 (410) & Device 3 (404) deactivated immediately with reasons
      expect(store.rows.get('sub-2')!.isActive).toBe(false);
      expect(store.rows.get('sub-2')!.revokedReason).toBe('PUSH_ENDPOINT_GONE_410');
      expect(store.rows.get('sub-2')!.lastFailureStatus).toBe(410);
      expect(store.rows.get('sub-3')!.isActive).toBe(false);
      expect(store.rows.get('sub-3')!.revokedReason).toBe('PUSH_ENDPOINT_NOT_FOUND_404');
      expect(store.rows.get('sub-3')!.lastFailureStatus).toBe(404);

      // Audit logs and console output contain ZERO raw endpoints, subscriber keys, or VAPID private keys
      const serializedOutputs = JSON.stringify({
        audits: store.auditLogs,
        logs: [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errSpy.mock.calls],
      });
      for (const secret of [
        ep1,
        ep2,
        ep3,
        'SECRET_EP_DEV_1',
        'SECRET_EP_DEV_2_GONE',
        'SECRET_EP_DEV_3_404',
        auth1,
        auth2,
        auth3,
        dev1Keys.publicKeyBase64Url,
        vapidPair.privateKeyBase64Url,
      ]) {
        expect(serializedOutputs).not.toContain(secret);
      }
      expect(serializedOutputs).toContain(hashPushEndpoint(ep2));
    });

    it('applies bounded retry/backoff for transient 503/timeout failures and avoids infinite retries for permanent 400/security errors', async () => {
      const k1 = generateP256Keypair();
      const k2 = generateP256Keypair();
      const k3 = generateP256Keypair();
      const store = createInMemorySubStore([
        {
          id: 'sub-transient-recover',
          companyId: COMPANY_A_ID,
          userId: USER_EMP_ID,
          endpoint: 'https://fcm.googleapis.com/fcm/send/recover',
          p256dh: k1.publicKeyBase64Url,
          auth: crypto.randomBytes(16).toString('base64url'),
          consecutiveFailures: 2,
        },
        {
          id: 'sub-transient-exhaust',
          companyId: COMPANY_A_ID,
          userId: USER_EMP_ID,
          endpoint: 'https://fcm.googleapis.com/fcm/send/exhaust',
          p256dh: k2.publicKeyBase64Url,
          auth: crypto.randomBytes(16).toString('base64url'),
          consecutiveFailures: 0,
        },
        {
          id: 'sub-permanent-400',
          companyId: COMPANY_A_ID,
          userId: USER_EMP_ID,
          endpoint: 'https://fcm.googleapis.com/fcm/send/perm400',
          p256dh: k3.publicKeyBase64Url,
          auth: crypto.randomBytes(16).toString('base64url'),
          consecutiveFailures: 0,
        },
      ]);

      const attemptCounts = new Map<string, number>();
      const sleepDelays: number[] = [];
      const publicDns: PushDnsLookupFn = async () => [{ address: '142.250.190.46', family: 4 }];
      const { requestFn } = createMockHttpsRequest((cap, respond) => {
        const path = String(cap.options.path || '');
        const nextCount = (attemptCounts.get(path) ?? 0) + 1;
        attemptCounts.set(path, nextCount);

        if (path.includes('recover')) {
          if (nextCount === 1) respond(503);
          else respond(201);
        } else if (path.includes('exhaust')) {
          respond(429, { 'retry-after': '1' });
        } else {
          respond(400);
        }
      });

      const transport = new PushHttpsTransport({ dnsLookupFn: publicDns, requestFn });
      const nowMs = Date.parse('2026-12-27T09:05:00.000Z');

      const summary = await WebPushDeliveryService.deliverBiometricPushForNotification(
        {
          companyId: COMPANY_A_ID,
          targetUserId: USER_EMP_ID,
          notificationId: 'notif-retry',
          notificationCreated: true,
          type: 'BIOMETRIC_CHECK_OUT',
          title: 'Check-out',
          body: 'Recorded on 27 Dec 2026 at 06:00 PM',
          actionUrl: '/attendance',
          attendancePunchEventId: ATT_PUNCH_EVENT_ID,
          workDate: '2026-12-27',
          punchTime: new Date('2026-12-27T09:04:00.000Z'),
        },
        {
          prismaClient: store.mockPrisma,
          transport,
          nowMs,
          maxRetries: 2,
          retryBaseMs: 250,
          sleepFn: async (ms) => {
            sleepDelays.push(ms);
          },
        }
      );

      const byId = new Map(summary.results.map((r) => [r.subscriptionId, r]));
      expect(byId.get('sub-transient-recover')).toMatchObject({ outcome: 'DELIVERED', attempts: 2 });
      expect(store.rows.get('sub-transient-recover')!.consecutiveFailures).toBe(0);

      // Exhausted after exactly 1 initial + 2 retries = 3 attempts (bounded, no infinite loop)
      expect(byId.get('sub-transient-exhaust')).toMatchObject({
        outcome: 'FAILED_TRANSIENT',
        attempts: 3,
        statusCode: 429,
      });
      expect(store.rows.get('sub-transient-exhaust')!.consecutiveFailures).toBe(1);
      expect(store.rows.get('sub-transient-exhaust')!.lastFailureStatus).toBe(429);

      // Permanent 400 made strictly 1 attempt (zero retries)
      expect(byId.get('sub-permanent-400')).toMatchObject({
        outcome: 'FAILED_PERMANENT',
        attempts: 1,
        statusCode: 400,
      });
      expect(sleepDelays.length).toBeGreaterThanOrEqual(3);
    });

    it('quarantines endpoints immediately on delivery-time DNS rebinding or 3xx redirect security violations', async () => {
      const k1 = generateP256Keypair();
      const store = createInMemorySubStore([
        {
          id: 'sub-rebound',
          companyId: COMPANY_A_ID,
          userId: USER_EMP_ID,
          endpoint: 'https://rebind.example.org/push/tok',
          p256dh: k1.publicKeyBase64Url,
          auth: crypto.randomBytes(16).toString('base64url'),
        },
      ]);

      const { requestFn, capturedRequests } = createMockHttpsRequest((_cap, respond) => {
        respond(201);
      });
      const transport = new PushHttpsTransport({
        dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        requestFn,
      });

      const summary = await WebPushDeliveryService.deliverBiometricPushForNotification(
        {
          companyId: COMPANY_A_ID,
          targetUserId: USER_EMP_ID,
          notificationId: 'notif-sec',
          notificationCreated: true,
          type: 'BIOMETRIC_CHECK_IN',
          title: 'Check-in',
          body: 'Recorded on 27 Dec 2026 at 09:00 AM',
          actionUrl: '/attendance',
          attendancePunchEventId: ATT_PUNCH_EVENT_ID,
          workDate: '2026-12-27',
          punchTime: new Date(),
        },
        { prismaClient: store.mockPrisma, transport, retryBaseMs: 0 }
      );

      expect(capturedRequests).toHaveLength(0);
      expect(summary.results[0]).toMatchObject({
        outcome: 'DEACTIVATED_SECURITY',
        attempts: 1,
        errorCode: 'UNSAFE_PUSH_ENDPOINT_HOST',
      });
      expect(store.rows.get('sub-rebound')!.isActive).toBe(false);
      expect(store.rows.get('sub-rebound')!.revokedReason).toBe('UNSAFE_PUSH_ENDPOINT_HOST');
      expect(store.auditLogs.some((a) => a.action === 'PUSH_SUBSCRIPTION_SECURITY_REVOKED')).toBe(
        true
      );
    });
  });

  describe('4. Biometric Check-in / Check-out Phase 1 Integration & Failure Isolation', () => {
    it('dispatches Web Push ONLY for newly created (created === true) employee, ADMIN, and SUPER_ADMIN notifications, excludes VICE_ADMIN, preserves missing-employee behavior, and never disrupts reconciliation on push failure', async () => {
      const checkInTime = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago (fresh)
      const checkOutTime = new Date(Date.now() - 2 * 60 * 1000); // 2 min ago (fresh)
      const empNoUserId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
      const rawPunchInId = RAW_PUNCH_ID;
      const rawPunchOutId = '77777777-7777-4777-8777-777777777702';
      const rawPunchNoUserId = '77777777-7777-4777-8777-777777777703';

      const dayShift = {
        id: '44444444-4444-4444-8444-444444444441',
        companyId: COMPANY_A_ID,
        code: 'DAY8',
        name: 'Day 8h Shift',
        startTime: '09:00',
        endTime: '17:00',
        isOvernight: false,
        graceMinutes: 15,
        halfDayMinutes: 240,
        isActive: true,
      };

      const employees = [
        {
          id: EMP_ID,
          companyId: COMPANY_A_ID,
          employeeCode: 'EMP-1001',
          fullName: 'Asha Rao',
          biometricDeviceId: '1001',
          status: 'ACTIVE',
          userId: USER_EMP_ID,
          shiftId: dayShift.id,
          shift: dayShift,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
        {
          id: empNoUserId,
          companyId: COMPANY_A_ID,
          employeeCode: 'EMP-1002',
          fullName: 'Kiran Patel',
          biometricDeviceId: '1002',
          status: 'ACTIVE',
          userId: null,
          shiftId: dayShift.id,
          shift: dayShift,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
      ];

      const users = [
        { id: USER_EMP_ID, companyId: COMPANY_A_ID, role: 'EMPLOYEE', isActive: true },
        { id: USER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'ADMIN', isActive: true },
        { id: USER_SUPER_ADMIN_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: true },
        { id: USER_VICE_ADMIN_ID, companyId: COMPANY_A_ID, role: 'VICE_ADMIN', isActive: true },
      ];

      const rawPunches: Array<Record<string, any>> = [
        {
          id: rawPunchInId,
          companyId: COMPANY_A_ID,
          terminalId: DEVICE_ID,
          userEnrollmentId: '1001',
          punchTime: checkInTime,
          inOutMode: 'CHECK_OUT', // Deliberately opposite to prove authoritative reconciled CHECK_IN is used
          syncStatus: 'PENDING',
          errorMessage: null,
          matchedEmployeeId: EMP_ID,
          createdAt: checkInTime,
        },
        {
          id: rawPunchOutId,
          companyId: COMPANY_A_ID,
          terminalId: DEVICE_ID,
          userEnrollmentId: '1001',
          punchTime: checkOutTime,
          inOutMode: 'CHECK_IN', // Reconciles as CHECK_OUT (2nd punch of day)
          syncStatus: 'PENDING',
          errorMessage: null,
          matchedEmployeeId: EMP_ID,
          createdAt: checkOutTime,
        },
        {
          id: rawPunchNoUserId,
          companyId: COMPANY_A_ID,
          terminalId: DEVICE_ID,
          userEnrollmentId: '1002',
          punchTime: checkOutTime,
          inOutMode: 'CHECK_IN',
          syncStatus: 'PENDING',
          errorMessage: null,
          matchedEmployeeId: empNoUserId,
          createdAt: checkOutTime,
        },
      ];

      const attendances: Array<Record<string, any>> = [];
      const events: Array<Record<string, any>> = [];
      const createdNotifications = new Map<string, Record<string, any>>();
      let eventSeq = 0;

      const enqueueSpy = vi
        .spyOn(WebPushDeliveryService, 'enqueueBiometricPushSafely')
        .mockImplementation((input) => {
          // Simulate push failure throwing — reconciliation & in-app notifications must still succeed cleanly
          if (input.targetUserId === USER_SUPER_ADMIN_ID) {
            throw new PushTransportError({
              code: 'PUSH_DELIVERY_TIMEOUT',
              message: 'Simulated push failure',
              retryable: true,
            });
          }
          return { queued: true };
        });

      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
      vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(prisma)) as never);
      vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: 'locked' }] as never);
      vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1 as never);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: COMPANY_A_ID,
        timezone: 'Asia/Kolkata',
      } as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([] as never);
      vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValue({
        id: DEVICE_ID,
        companyId: COMPANY_A_ID,
      } as never);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null as never);
      vi.spyOn(prisma.leaveRequest, 'findFirst').mockResolvedValue(null as never);
      vi.spyOn(prisma.payrollPeriod, 'findFirst').mockResolvedValue(null as never);
      vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([] as never);
      vi.spyOn(prisma.shift, 'findUnique').mockResolvedValue(dayShift as never);

      vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) =>
        employees.find((e) => e.id === args?.where?.id) ?? null) as never);
      vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return (
          employees.find(
            (e) =>
              (!w.companyId || e.companyId === w.companyId) &&
              (!w.id || e.id === w.id) &&
              (!w.biometricDeviceId || e.biometricDeviceId === w.biometricDeviceId)
          ) ?? null
        );
      }) as never);
      vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return employees.filter(
          (e) =>
            (!w.companyId || e.companyId === w.companyId) &&
            (typeof w.biometricDeviceId !== 'string' || e.biometricDeviceId === w.biometricDeviceId)
        );
      }) as never);

      vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) =>
        users.find((u) => u.id === args?.where?.id) ?? null) as never);
      vi.spyOn(prisma.user, 'findFirst').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return users.find((u) => u.id === w.id && (!w.companyId || u.companyId === w.companyId)) ?? null;
      }) as never);
      vi.spyOn(prisma.user, 'findMany').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return users.filter((u) => {
          if (w.companyId !== undefined && u.companyId !== w.companyId) return false;
          if (w.isActive !== undefined && u.isActive !== w.isActive) return false;
          if (w.role?.in && !w.role.in.includes(u.role)) return false;
          if (typeof w.role === 'string' && u.role !== w.role) return false;
          return true;
        });
      }) as never);

      vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return rawPunches
          .filter((p) => {
            if (w.companyId && p.companyId !== w.companyId) return false;
            if (w.terminalId && p.terminalId !== w.terminalId) return false;
            if (w.id?.in && !w.id.in.includes(p.id)) return false;
            if (typeof w.syncStatus === 'string' && p.syncStatus !== w.syncStatus) return false;
            return true;
          })
          .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime())
          .map((p) => ({ id: p.id }));
      }) as never);

      vi.spyOn(prisma.rawPunchLog, 'findUnique').mockImplementation((async (args: any) => {
        const p = rawPunches.find((item) => item.id === args?.where?.id);
        if (!p) return null;
        return {
          ...p,
          company: { id: p.companyId, timezone: 'Asia/Kolkata' },
          terminal: { id: DEVICE_ID, name: 'eSSL X2008 Main', location: 'Lobby' },
          matchedEmployee: employees.find((e) => e.id === p.matchedEmployeeId) ?? null,
        };
      }) as never);

      vi.spyOn(prisma.rawPunchLog, 'update').mockImplementation((async (args: any) => {
        const p = rawPunches.find((item) => item.id === args?.where?.id);
        if (p) Object.assign(p, args.data);
        return p;
      }) as never);

      vi.spyOn(prisma.rawPunchLog, 'updateMany').mockImplementation((async (args: any) => {
        let count = 0;
        for (const p of rawPunches) {
          if (args?.where?.id && p.id !== args.where.id) continue;
          if (args?.where?.syncStatus?.notIn?.includes(p.syncStatus)) continue;
          Object.assign(p, args.data);
          count += 1;
        }
        return { count };
      }) as never);

      vi.spyOn(prisma.attendance, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id) return attendances.find((a) => a.id === args.where.id) ?? null;
        const key = args?.where?.companyId_employeeId_workDate;
        if (!key) return null;
        return (
          attendances.find(
            (a) =>
              a.companyId === key.companyId &&
              a.employeeId === key.employeeId &&
              a.workDate.toISOString() === new Date(key.workDate).toISOString()
          ) ?? null
        );
      }) as never);

      vi.spyOn(prisma.attendance, 'create').mockImplementation((async (args: any) => {
        const row = {
          id: `att-${attendances.length + 1}`,
          ...args.data,
          workDate: new Date(args.data.workDate),
        };
        attendances.push(row);
        return row;
      }) as never);

      vi.spyOn(prisma.attendance, 'update').mockImplementation((async (args: any) => {
        const row = attendances.find((a) => a.id === args?.where?.id);
        if (row) Object.assign(row, args.data);
        return row;
      }) as never);

      vi.spyOn((prisma as any).attendancePunchEvent, 'findMany').mockImplementation((async (args: any) => {
        const w = args?.where ?? {};
        return events
          .filter((e) => e.attendanceId === w.attendanceId && e.companyId === w.companyId)
          .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
      }) as never);

      vi.spyOn((prisma as any).attendancePunchEvent, 'create').mockImplementation((async (args: any) => {
        eventSeq += 1;
        const row = {
          id: `88888888-8888-4888-8888-${String(eventSeq).padStart(12, '0')}`,
          companyId: args.data.companyId,
          attendanceId: args.data.attendanceId,
          rawPunchLogId: args.data.rawPunchLogId ?? null,
          punchTime: new Date(args.data.punchTime),
          inOutMode: args.data.inOutMode,
          source: args.data.source,
          createdAt: new Date(Date.now() + eventSeq),
        };
        events.push(row);
        return row;
      }) as never);

      vi.spyOn((prisma as any).attendancePunchEvent, 'update').mockImplementation((async (args: any) => {
        const row = events.find((e) => e.id === args?.where?.id);
        if (row) Object.assign(row, args.data);
        return row;
      }) as never);

      vi.spyOn((prisma as any).attendanceInterval, 'deleteMany').mockResolvedValue({ count: 0 } as never);
      vi.spyOn((prisma as any).attendanceInterval, 'create').mockImplementation((async (args: any) => ({
        id: `iv-${Math.random()}`,
        ...args.data,
      })) as never);

      vi.spyOn(prisma.notification, 'findUnique').mockImplementation((async (args: any) => {
        const key = args?.where?.companyId_dedupeKey?.dedupeKey;
        return createdNotifications.get(key) ?? null;
      }) as never);

      vi.spyOn(prisma.notification, 'create').mockImplementation((async (args: any) => {
        const existing = createdNotifications.get(args.data.dedupeKey);
        if (existing) {
          const err = new Error('Unique constraint failed') as Error & { code?: string };
          err.code = 'P2002';
          throw err;
        }
        const row = {
          id: crypto.randomUUID(),
          companyId: args.data.companyId,
          dedupeKey: args.data.dedupeKey,
          audience: args.data.audience,
          targetUserId: args.data.targetUserId,
          status: 'ACTIVE',
        };
        createdNotifications.set(args.data.dedupeKey, row);
        return row;
      }) as never);

      vi.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 1 } as never);

      // Run #1: Brand-new biometric CHECK_IN event -> creates 3 in-app notifications & enqueues 3 pushes
      const res1 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
        COMPANY_A_ID,
        DEVICE_ID,
        [rawPunchInId]
      );
      expect(res1.processed).toBe(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(3);

      const checkInTargets = enqueueSpy.mock.calls.map((c) => c[0].targetUserId);
      expect(checkInTargets).toEqual([USER_EMP_ID, USER_ADMIN_ID, USER_SUPER_ADMIN_ID]);
      expect(checkInTargets).not.toContain(USER_VICE_ADMIN_ID);
      expect(enqueueSpy.mock.calls[0][0]).toMatchObject({
        title: 'Check-in',
        type: 'BIOMETRIC_CHECK_IN',
        notificationCreated: true,
        actionUrl: '/attendance',
      });
      // Admin push body includes employee display name
      expect(enqueueSpy.mock.calls[1][0].body).toContain('Asha Rao');

      // Run #2: Brand-new biometric CHECK_OUT event -> enqueues 3 Check-out pushes
      enqueueSpy.mockClear();
      const res2 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
        COMPANY_A_ID,
        DEVICE_ID,
        [rawPunchOutId]
      );
      expect(res2.processed).toBe(1);
      expect(enqueueSpy).toHaveBeenCalledTimes(3);
      expect(enqueueSpy.mock.calls[0][0]).toMatchObject({
        title: 'Check-out',
        type: 'BIOMETRIC_CHECK_OUT',
        notificationCreated: true,
      });

      // Run #3: Missing linked employee user account (employee.userId === null) -> still pushes to ADMIN & SUPER_ADMIN without crashing
      enqueueSpy.mockClear();
      const res3 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
        COMPANY_A_ID,
        DEVICE_ID,
        [rawPunchNoUserId]
      );
      expect(res3.processed).toBe(1);
      expect(enqueueSpy.mock.calls.map((c) => c[0].targetUserId)).toEqual([
        USER_ADMIN_ID,
        USER_SUPER_ADMIN_ID,
      ]);
      expect(enqueueSpy.mock.calls[0][0].body).toContain('Kiran Patel');

      // Run #4: Duplicate processing of an already-reconciled punch -> ZERO push!
      enqueueSpy.mockClear();
      await PunchReconciliationService.reconcileIngestedPunchesByIds(
        COMPANY_A_ID,
        DEVICE_ID,
        [rawPunchInId]
      );
      expect(enqueueSpy).not.toHaveBeenCalled();
    });

    it('enforces bounded background queue capacity to prevent notification storms and runs OS-independently', async () => {
      WebPushDeliveryService.configureQueueLimitsForTesting({
        maxConcurrentJobs: 2,
        maxQueuedJobs: 3,
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const deliverSpy = vi
        .spyOn(WebPushDeliveryService, 'deliverBiometricPushForNotification')
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              setTimeout(
                () =>
                  resolve({
                    dispatched: true,
                    deliveredCount: 1,
                    failedCount: 0,
                    deactivatedCount: 0,
                    results: [],
                  }),
                30
              );
            })
        );

      const mockSubClient = {
        pushSubscription: { findMany: vi.fn(async () => []) },
      } as unknown as typeof prisma;

      const results = Array.from({ length: 8 }, (_, i) =>
        WebPushDeliveryService.enqueueBiometricPushSafely(
          {
            companyId: COMPANY_A_ID,
            targetUserId: USER_EMP_ID,
            notificationId: `storm-${i}`,
            notificationCreated: true,
            type: 'BIOMETRIC_CHECK_IN',
            title: 'Check-in',
            body: 'Recorded on 27 Dec 2026 at 09:00 AM',
            actionUrl: '/attendance',
            attendancePunchEventId: ATT_PUNCH_EVENT_ID,
            workDate: '2026-12-27',
            punchTime: new Date(),
          },
          { prismaClient: mockSubClient }
        )
      );

      // First 2 immediately start in workers + 3 queued = 5 accepted; remaining 3 dropped cleanly
      const acceptedCount = results.filter((r) => r.queued).length;
      const droppedCount = results.filter((r) => r.skippedReason === 'QUEUE_CAPACITY_REACHED').length;
      expect(acceptedCount).toBe(5);
      expect(droppedCount).toBe(3);
      expect(warnSpy).toHaveBeenCalled();

      await WebPushDeliveryService.flushPendingJobsForTesting();
      expect(deliverSpy).toHaveBeenCalledTimes(5);
    });
  });
});
