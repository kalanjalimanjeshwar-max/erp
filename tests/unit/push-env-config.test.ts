import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { envSchema, parsePushHistoricalKeys } from '../../src/server/config/env.js';

const VALID_PG_URL = 'postgresql://erp_user:strongpass@localhost:5432/core_erp?schema=public';
const VALID_SESSION_SECRET = '9f4c2a1b8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b';
const VALID_BANK_KEY = 'a'.repeat(64);
const VALID_PUSH_KEY = 'b'.repeat(64);
const VALID_PUSH_HIST_KEY = 'c'.repeat(64);

function generateValidVapidPair(): { publicKey: string; privateKey: string } {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'),
    privateKey: ecdh.getPrivateKey().toString('base64url'),
  };
}

describe('Phase 2A — Web Push & Dedicated Push Encryption Env Configuration', () => {
  it('defaults PUSH_NOTIFICATIONS_ENABLED to "false" and allows existing dev & production deployments without push vars', () => {
    const devResult = envSchema.safeParse({
      NODE_ENV: 'development',
      DATABASE_URL: VALID_PG_URL,
    });
    expect(devResult.success).toBe(true);
    if (devResult.success) {
      expect(devResult.data.PUSH_NOTIFICATIONS_ENABLED).toBe('false');
      expect(devResult.data.PUSH_ACTIVE_KEY_ID).toBe('k1');
    }

    const prodResult = envSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      SESSION_SECRET: VALID_SESSION_SECRET,
      BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
    });
    expect(prodResult.success).toBe(true);
    if (prodResult.success) {
      expect(prodResult.data.PUSH_NOTIFICATIONS_ENABLED).toBe('false');
    }
  });

  it('requires valid VAPID keys and subject when PUSH_NOTIFICATIONS_ENABLED=true', () => {
    const missingVapid = envSchema.safeParse({
      NODE_ENV: 'development',
      DATABASE_URL: VALID_PG_URL,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
    });
    expect(missingVapid.success).toBe(false);
    if (!missingVapid.success) {
      const paths = missingVapid.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('VAPID_PUBLIC_KEY');
      expect(paths).toContain('VAPID_PRIVATE_KEY');
      expect(paths).toContain('VAPID_SUBJECT');
    }

    // Invalid compressed public key (wrong length/prefix), invalid private key length, invalid subject
    const badVapid = envSchema.safeParse({
      NODE_ENV: 'development',
      DATABASE_URL: VALID_PG_URL,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
      VAPID_PUBLIC_KEY: Buffer.alloc(33, 0x02).toString('base64url'),
      VAPID_PRIVATE_KEY: Buffer.alloc(16, 0x01).toString('base64url'),
      VAPID_SUBJECT: 'http://insecure.local',
    });
    expect(badVapid.success).toBe(false);
    if (!badVapid.success) {
      const paths = badVapid.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('VAPID_PUBLIC_KEY');
      expect(paths).toContain('VAPID_PRIVATE_KEY');
      expect(paths).toContain('VAPID_SUBJECT');
    }
  });

  it('accepts valid VAPID keys with mailto: or https:// subject and requires PUSH_ENCRYPTION_KEY in production', () => {
    const vapid = generateValidVapidPair();

    // Production with PUSH_NOTIFICATIONS_ENABLED=true but missing PUSH_ENCRYPTION_KEY must fail closed
    const prodMissingPushKey = envSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      SESSION_SECRET: VALID_SESSION_SECRET,
      BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: 'mailto:alerts@acme-industrial.org',
    });
    expect(prodMissingPushKey.success).toBe(false);
    if (!prodMissingPushKey.success) {
      expect(prodMissingPushKey.error.issues.map((i) => i.path.join('.'))).toContain(
        'PUSH_ENCRYPTION_KEY'
      );
    }

    // Production with valid VAPID + PUSH_ENCRYPTION_KEY + valid mailto subject passes
    const prodValidMailto = envSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      SESSION_SECRET: VALID_SESSION_SECRET,
      BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: 'mailto:alerts@acme-industrial.org',
      PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
      PUSH_ACTIVE_KEY_ID: 'k2',
      PUSH_HISTORICAL_KEYS: JSON.stringify({ k1: VALID_PUSH_HIST_KEY }),
      BIOMETRIC_PUSH_MAX_AGE_MINUTES: '30',
      PUSH_DELIVERY_TIMEOUT_MS: '5000',
      PUSH_TTL_SECONDS: '900',
    });
    expect(prodValidMailto.success).toBe(true);

    // Production with valid https:// subject also passes
    const prodValidHttps = envSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      SESSION_SECRET: VALID_SESSION_SECRET,
      BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: 'https://erp.acme-industrial.org',
      PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
    });
    expect(prodValidHttps.success).toBe(true);

    // Production rejects placeholder VAPID_SUBJECT
    const prodPlaceholderSubject = envSchema.safeParse({
      NODE_ENV: 'production',
      DATABASE_URL: VALID_PG_URL,
      SESSION_SECRET: VALID_SESSION_SECRET,
      BANK_ENCRYPTION_KEY: VALID_BANK_KEY,
      PUSH_NOTIFICATIONS_ENABLED: 'true',
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: 'mailto:alerts@yourcompany.com',
      PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
    });
    expect(prodPlaceholderSubject.success).toBe(false);
  });

  it('validates PUSH_HISTORICAL_KEYS conflicts and push numeric bounds', () => {
    const conflictResult = envSchema.safeParse({
      NODE_ENV: 'development',
      DATABASE_URL: VALID_PG_URL,
      PUSH_ENCRYPTION_KEY: VALID_PUSH_KEY,
      PUSH_ACTIVE_KEY_ID: 'k1',
      PUSH_HISTORICAL_KEYS: JSON.stringify({ k1: VALID_PUSH_HIST_KEY }),
    });
    expect(conflictResult.success).toBe(false);

    const outOfRange = envSchema.safeParse({
      NODE_ENV: 'development',
      DATABASE_URL: VALID_PG_URL,
      BIOMETRIC_PUSH_MAX_AGE_MINUTES: '0',
      PUSH_DELIVERY_TIMEOUT_MS: '500',
      PUSH_TTL_SECONDS: '999999',
    });
    expect(outOfRange.success).toBe(false);
    if (!outOfRange.success) {
      const paths = outOfRange.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('BIOMETRIC_PUSH_MAX_AGE_MINUTES');
      expect(paths).toContain('PUSH_DELIVERY_TIMEOUT_MS');
      expect(paths).toContain('PUSH_TTL_SECONDS');
    }

    expect(parsePushHistoricalKeys(JSON.stringify({ k1: VALID_PUSH_HIST_KEY }))).toEqual({
      k1: VALID_PUSH_HIST_KEY,
    });
    expect(parsePushHistoricalKeys('invalid-json')).toEqual({});
  });
});
