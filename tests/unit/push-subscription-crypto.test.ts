import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hashPushEndpoint,
  PUSH_CRYPTO_MAX_ENVELOPE_LENGTH,
  PushSubscriptionCryptoError,
  PushSubscriptionCryptoService,
} from '../../src/server/security/push-subscription-crypto.service.js';

const KEY_K1 = '1'.repeat(64);
const KEY_K2 = '2'.repeat(64);
const KEY_K3 = '3'.repeat(64);

describe('Phase 2A — PushSubscriptionCryptoService (AES-256-GCM)', () => {
  const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    PUSH_ENCRYPTION_KEY: process.env.PUSH_ENCRYPTION_KEY,
    PUSH_ACTIVE_KEY_ID: process.env.PUSH_ACTIVE_KEY_ID,
    PUSH_HISTORICAL_KEYS: process.env.PUSH_HISTORICAL_KEYS,
    BANK_ENCRYPTION_KEY: process.env.BANK_ENCRYPTION_KEY,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.PUSH_ENCRYPTION_KEY = KEY_K1;
    process.env.PUSH_ACTIVE_KEY_ID = 'k1';
    process.env.PUSH_HISTORICAL_KEYS = '{}';
    PushSubscriptionCryptoService.resetKeyRingForTesting();
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv.NODE_ENV;
    process.env.PUSH_ENCRYPTION_KEY = originalEnv.PUSH_ENCRYPTION_KEY;
    process.env.PUSH_ACTIVE_KEY_ID = originalEnv.PUSH_ACTIVE_KEY_ID;
    process.env.PUSH_HISTORICAL_KEYS = originalEnv.PUSH_HISTORICAL_KEYS;
    process.env.BANK_ENCRYPTION_KEY = originalEnv.BANK_ENCRYPTION_KEY;
    process.env.SESSION_SECRET = originalEnv.SESSION_SECRET;
    PushSubscriptionCryptoService.resetKeyRingForTesting();
  });

  it('encrypts and decrypts endpoint (including 2048-byte URLs), p256dh, and auth with fresh IVs', () => {
    const longEndpoint = `https://fcm.googleapis.com/fcm/send/${'a'.repeat(2000)}`;
    const p256dh = Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(64)]).toString('base64url');
    const auth = crypto.randomBytes(16).toString('base64url');

    const enc1 = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
      endpoint: longEndpoint,
      p256dh,
      auth,
    });
    const enc2 = PushSubscriptionCryptoService.encryptSubscriptionMaterial({
      endpoint: longEndpoint,
      p256dh,
      auth,
    });

    expect(enc1.endpointHash).toMatch(/^[0-9a-f]{64}$/);
    expect(enc1.endpointHash).toBe(hashPushEndpoint(longEndpoint));
    expect(enc1.endpointHash).toBe(enc2.endpointHash);
    expect(enc1.encryptionKeyVersion).toBe('k1');

    // Every write must use a fresh random IV (different ciphertexts for identical plaintext)
    expect(enc1.endpoint).not.toBe(enc2.endpoint);
    expect(enc1.p256dhEncrypted).not.toBe(enc2.p256dhEncrypted);
    expect(enc1.authEncrypted).not.toBe(enc2.authEncrypted);

    // Envelopes must be well within the 4096-char ceiling even for 2048-byte endpoints
    expect(enc1.endpoint.startsWith('enc:v1:k1:')).toBe(true);
    expect(enc1.endpoint.length).toBeLessThanOrEqual(PUSH_CRYPTO_MAX_ENVELOPE_LENGTH);
    expect(enc1.endpoint.length).toBeGreaterThan(255); // Confirms 255-char bank limit is NOT imposed

    const dec = PushSubscriptionCryptoService.decryptSubscriptionMaterial({
      endpoint: enc1.endpoint,
      p256dhEncrypted: enc1.p256dhEncrypted,
      authEncrypted: enc1.authEncrypted,
    });
    expect(dec).toEqual({
      endpoint: longEndpoint,
      p256dh,
      auth,
    });
  });

  it('strictly enforces the 4096-character ciphertext envelope ceiling', () => {
    const oversizedPlaintext = 'x'.repeat(3200); // > 4096 chars once base64 + IV/tag/header encoded
    expect(() => PushSubscriptionCryptoService.encrypt(oversizedPlaintext)).toThrow(
      PushSubscriptionCryptoError
    );
    try {
      PushSubscriptionCryptoService.encrypt(oversizedPlaintext);
    } catch (err) {
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_ENVELOPE_TOO_LARGE');
    }
  });

  it('enforces strict ciphertext-only decryption and rejects plaintext, malformed, unsupported version, and tampered payloads', () => {
    // Plaintext must be rejected (no dual-read legacy fallback)
    expect(() =>
      PushSubscriptionCryptoService.decrypt('https://fcm.googleapis.com/fcm/send/plaintext')
    ).toThrow(PushSubscriptionCryptoError);

    try {
      PushSubscriptionCryptoService.decrypt('plaintext-key-material');
    } catch (err) {
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_PLAINTEXT_REJECTED');
    }

    // Empty string rejected
    expect(() => PushSubscriptionCryptoService.decrypt('')).toThrow(PushSubscriptionCryptoError);

    // Unsupported envelope version rejected
    try {
      PushSubscriptionCryptoService.decrypt('enc:v2:k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    } catch (err) {
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_UNSUPPORTED_VERSION');
    }

    // Tampered ciphertext / auth tag rejected
    const validEnvelope = PushSubscriptionCryptoService.encrypt('https://web.push.apple.com/token123');
    const parts = validEnvelope.split(':');
    const rawBuf = Buffer.from(parts[3], 'base64');
    rawBuf[rawBuf.length - 1] ^= 0xff; // Flip a bit in ciphertext
    const tamperedEnvelope = `${parts[0]}:${parts[1]}:${parts[2]}:${rawBuf.toString('base64')}`;

    try {
      PushSubscriptionCryptoService.decrypt(tamperedEnvelope);
      expect.unreachable('Tampered ciphertext must fail authentication');
    } catch (err) {
      expect(err).toBeInstanceOf(PushSubscriptionCryptoError);
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_AUTH_FAILED');
    }
  });

  it('supports seamless multi-step key rotation (k1 -> k2 -> k3) via PUSH_HISTORICAL_KEYS', () => {
    const originalEndpoint = 'https://fcm.googleapis.com/fcm/send/rotation-device-1';
    const encK1 = PushSubscriptionCryptoService.encrypt(originalEndpoint);
    expect(PushSubscriptionCryptoService.extractEnvelopeKeyId(encK1)).toBe('k1');
    expect(PushSubscriptionCryptoService.getEnvelopeStatus(encK1)).toEqual({
      category: 'ACTIVE_KEY',
      keyId: 'k1',
    });

    // Rotate active key to k2 while retaining k1 in historical ring
    process.env.PUSH_ENCRYPTION_KEY = KEY_K2;
    process.env.PUSH_ACTIVE_KEY_ID = 'k2';
    process.env.PUSH_HISTORICAL_KEYS = JSON.stringify({ k1: KEY_K1 });
    PushSubscriptionCryptoService.resetKeyRingForTesting();

    expect(PushSubscriptionCryptoService.getActiveKeyId()).toBe('k2');
    expect(PushSubscriptionCryptoService.getEnvelopeStatus(encK1)).toEqual({
      category: 'HISTORICAL_KEY',
      keyId: 'k1',
    });
    expect(PushSubscriptionCryptoService.decrypt(encK1)).toBe(originalEndpoint);

    const encK2 = PushSubscriptionCryptoService.encrypt(originalEndpoint);
    expect(PushSubscriptionCryptoService.extractEnvelopeKeyId(encK2)).toBe('k2');
    expect(PushSubscriptionCryptoService.isEncryptedWithActiveKey(encK2)).toBe(true);
    expect(PushSubscriptionCryptoService.isEncryptedWithActiveKey(encK1)).toBe(false);

    // Rotate active key to k3 with k1 + k2 historical
    process.env.PUSH_ENCRYPTION_KEY = KEY_K3;
    process.env.PUSH_ACTIVE_KEY_ID = 'k3';
    process.env.PUSH_HISTORICAL_KEYS = JSON.stringify({ k1: KEY_K1, k2: KEY_K2 });
    PushSubscriptionCryptoService.resetKeyRingForTesting();

    expect(PushSubscriptionCryptoService.decrypt(encK1)).toBe(originalEndpoint);
    expect(PushSubscriptionCryptoService.decrypt(encK2)).toBe(originalEndpoint);

    // Retiring k1 fails closed on old k1 ciphertext with PUSH_CRYPTO_UNKNOWN_KEY
    process.env.PUSH_HISTORICAL_KEYS = JSON.stringify({ k2: KEY_K2 });
    PushSubscriptionCryptoService.resetKeyRingForTesting();

    expect(PushSubscriptionCryptoService.getEnvelopeStatus(encK1)).toEqual({
      category: 'UNKNOWN_KEY',
      keyId: 'k1',
    });
    try {
      PushSubscriptionCryptoService.decrypt(encK1);
      expect.unreachable('Unknown retired key must fail closed');
    } catch (err) {
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_UNKNOWN_KEY');
    }
    expect(PushSubscriptionCryptoService.decrypt(encK2)).toBe(originalEndpoint);
  });

  it('fails closed in production when PUSH_ENCRYPTION_KEY is missing (zero fallback to BANK_ENCRYPTION_KEY or SESSION_SECRET)', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.PUSH_ENCRYPTION_KEY;
    process.env.BANK_ENCRYPTION_KEY = KEY_K1;
    process.env.SESSION_SECRET = 'a'.repeat(64);
    PushSubscriptionCryptoService.resetKeyRingForTesting();

    try {
      PushSubscriptionCryptoService.init();
      expect.unreachable('Production init without PUSH_ENCRYPTION_KEY must throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PushSubscriptionCryptoError);
      expect((err as PushSubscriptionCryptoError).code).toBe('PUSH_CRYPTO_KEY_REQUIRED');
    }
  });
});
