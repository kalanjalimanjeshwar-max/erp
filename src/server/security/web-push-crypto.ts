/**
 * CoreERP Phase 2C — RFC 8291 (aes128gcm) & RFC 8292 (VAPID ES256) Web Push Crypto
 *
 * Pure Node.js native `node:crypto` implementation (zero third-party crypto or
 * HTTP dependencies; identical behavior across Windows Server and Linux VPS):
 * - RFC 8292: VAPID JWT signed with ECDSA P-256 / SHA-256 (ES256, IEEE P1363 64-byte r||s)
 *   and formatted as `Authorization: vapid t=<jwt>, k=<publicKey>`.
 * - RFC 8291 + RFC 8188: `Content-Encoding: aes128gcm` payload encryption using
 *   ephemeral P-256 ECDH, HKDF-SHA-256, AES-128-GCM, and 86-byte content-coding header.
 *
 * Security invariants:
 * - Never logs raw VAPID private keys, subscriber p256dh/auth secrets, or endpoints.
 * - Validates keypair consistency between VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.
 * - Enforces RFC 8291 single-record payload size ceiling (<= 4096 bytes encrypted body).
 */

import crypto from 'node:crypto';
import { validatePushKeyMaterial } from './push-endpoint-validator.js';

export const WEB_PUSH_RECORD_SIZE = 4096;
export const WEB_PUSH_MAX_PLAINTEXT_BYTES = 3993; // 4096 - 86 (header) - 1 (0x02 delimiter) - 16 (GCM tag)
export const VAPID_DEFAULT_EXPIRATION_SECONDS = 12 * 60 * 60; // 12 hours (<= 24h RFC 8292 & APNs limit)
export const VAPID_MAX_EXPIRATION_SECONDS = 24 * 60 * 60;

const BASE64URL_UNPADDED_REGEX = /^[A-Za-z0-9_-]+$/;
const WEBPUSH_INFO_PREFIX = Buffer.from('WebPush: info\0', 'utf8');
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'utf8');

export class WebPushCryptoError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WebPushCryptoError';
    this.code = code;
  }
}

export interface VapidCredentials {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface EncryptedWebPushPayload {
  ciphertext: Buffer;
  contentEncoding: 'aes128gcm';
  salt: Buffer;
  serverPublicKey: Buffer;
}

export interface EncryptWebPushOptions {
  /** Deterministic overrides strictly for RFC test vectors / unit tests */
  salt?: Buffer;
  ephemeralPrivateKey?: Buffer;
  recordSize?: number;
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

/**
 * Validates VAPID public key (65-byte uncompressed P-256), private key (32-byte P-256 scalar),
 * subject (`mailto:` or `https://`), and verifies that the public key matches the private key.
 * Returns a Node.js `KeyObject` for ES256 signing without exposing private key bytes in errors.
 */
export function buildValidatedVapidPrivateKey(credentials: VapidCredentials): {
  privateKeyObject: crypto.KeyObject;
  publicKeyBase64Url: string;
  subject: string;
} {
  const publicKey = (credentials.publicKey || '').trim();
  const privateKey = (credentials.privateKey || '').trim();
  const subject = (credentials.subject || '').trim();

  if (!publicKey || !BASE64URL_UNPADDED_REGEX.test(publicKey)) {
    throw new WebPushCryptoError('INVALID_VAPID_PUBLIC_KEY', 'VAPID public key is missing or malformed.');
  }
  const pubBytes = Buffer.from(publicKey, 'base64url');
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new WebPushCryptoError(
      'INVALID_VAPID_PUBLIC_KEY',
      'VAPID public key must be a 65-byte uncompressed P-256 public key.'
    );
  }

  if (!privateKey || !BASE64URL_UNPADDED_REGEX.test(privateKey)) {
    throw new WebPushCryptoError('INVALID_VAPID_PRIVATE_KEY', 'VAPID private key is missing or malformed.');
  }
  const privBytes = Buffer.from(privateKey, 'base64url');
  if (privBytes.length !== 32) {
    throw new WebPushCryptoError(
      'INVALID_VAPID_PRIVATE_KEY',
      'VAPID private key must be a 32-byte P-256 private scalar.'
    );
  }

  if (!subject || /\s/.test(subject)) {
    throw new WebPushCryptoError('INVALID_VAPID_SUBJECT', 'VAPID subject is missing or malformed.');
  }
  const validMailto = /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(subject);
  let validHttpsOrigin = false;
  if (subject.startsWith('https://')) {
    try {
      const parsed = new URL(subject);
      validHttpsOrigin = parsed.protocol === 'https:' && parsed.hostname.length > 0;
    } catch {
      validHttpsOrigin = false;
    }
  }
  if (!validMailto && !validHttpsOrigin) {
    throw new WebPushCryptoError(
      'INVALID_VAPID_SUBJECT',
      'VAPID subject must be a valid mailto: address or https:// URL.'
    );
  }

  // Verify the provided public key mathematically corresponds to the P-256 private scalar
  let derivedPubBytes: Buffer;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(privBytes);
    derivedPubBytes = ecdh.getPublicKey(undefined, 'uncompressed');
  } catch {
    throw new WebPushCryptoError(
      'INVALID_VAPID_PRIVATE_KEY',
      'VAPID private key is not a valid P-256 private scalar.'
    );
  }

  if (
    derivedPubBytes.length !== pubBytes.length ||
    !crypto.timingSafeEqual(derivedPubBytes, pubBytes)
  ) {
    throw new WebPushCryptoError(
      'VAPID_KEYPAIR_MISMATCH',
      'Configured VAPID public key does not match the configured VAPID private key.'
    );
  }

  const x = pubBytes.subarray(1, 33).toString('base64url');
  const y = pubBytes.subarray(33, 65).toString('base64url');
  const d = privBytes.toString('base64url');

  try {
    const privateKeyObject = crypto.createPrivateKey({
      key: { kty: 'EC', crv: 'P-256', x, y, d },
      format: 'jwk',
    });
    return {
      privateKeyObject,
      publicKeyBase64Url: publicKey,
      subject,
    };
  } catch {
    throw new WebPushCryptoError(
      'INVALID_VAPID_KEYPAIR',
      'Failed to construct ECDSA P-256 signing key from VAPID credentials.'
    );
  }
}

/**
 * Generates an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<publicKey>`)
 * scoped to the exact HTTPS origin (`https://<hostname>`) of the push endpoint.
 */
export function buildVapidAuthorizationHeader(params: {
  audienceOrigin: string;
  credentials: VapidCredentials;
  expirationSeconds?: number;
  nowMs?: number;
}): { authorization: string; jwt: string; expiresAtEpochSeconds: number } {
  let normalizedOrigin: string;
  try {
    const parsed = new URL(params.audienceOrigin);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('non-https');
    }
    normalizedOrigin = `https://${parsed.hostname.toLowerCase()}`;
  } catch {
    throw new WebPushCryptoError(
      'INVALID_VAPID_AUDIENCE',
      'VAPID audience must be a valid HTTPS origin.'
    );
  }

  const { privateKeyObject, publicKeyBase64Url, subject } = buildValidatedVapidPrivateKey(
    params.credentials
  );

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const rawExpOffset = params.expirationSeconds ?? VAPID_DEFAULT_EXPIRATION_SECONDS;
  const boundedExpOffset =
    typeof rawExpOffset === 'number' && Number.isFinite(rawExpOffset)
      ? Math.min(Math.max(Math.trunc(rawExpOffset), 60), VAPID_MAX_EXPIRATION_SECONDS)
      : VAPID_DEFAULT_EXPIRATION_SECONDS;
  const exp = nowSec + boundedExpOffset;

  const headerB64 = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claimsB64 = toBase64Url(
    JSON.stringify({
      aud: normalizedOrigin,
      exp,
      sub: subject,
    })
  );
  const signingInput = `${headerB64}.${claimsB64}`;

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyObject,
    dsaEncoding: 'ieee-p1363',
  });
  if (signature.length !== 64) {
    throw new WebPushCryptoError(
      'VAPID_SIGNING_FAILED',
      'Unexpected ES256 VAPID signature length.'
    );
  }

  const jwt = `${signingInput}.${signature.toString('base64url')}`;
  return {
    authorization: `vapid t=${jwt}, k=${publicKeyBase64Url}`,
    jwt,
    expiresAtEpochSeconds: exp,
  };
}

/**
 * Encrypts a UTF-8 push notification payload per RFC 8291 + RFC 8188 (`aes128gcm`).
 *
 * Wire format (single final record):
 *   salt (16B) || rs (4B uint32 BE) || idlen (1B = 65) || as_public (65B)
 *   || AES-128-GCM(plaintext || 0x02) || authTag (16B)
 */
export function encryptWebPushPayload(
  payload: string | Buffer,
  subscriberKeys: { p256dh: string; auth: string },
  options?: EncryptWebPushOptions
): EncryptedWebPushPayload {
  const keyCheck = validatePushKeyMaterial(subscriberKeys.p256dh, subscriberKeys.auth);
  if ('code' in keyCheck) {
    throw new WebPushCryptoError('INVALID_SUBSCRIBER_KEYS', keyCheck.message);
  }

  const plaintextBuf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  if (plaintextBuf.length > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new WebPushCryptoError(
      'PUSH_PAYLOAD_TOO_LARGE',
      `Web Push payload (${plaintextBuf.length} bytes) exceeds maximum allowed size of ${WEB_PUSH_MAX_PLAINTEXT_BYTES} bytes.`
    );
  }

  const recordSize = options?.recordSize ?? WEB_PUSH_RECORD_SIZE;
  if (!Number.isInteger(recordSize) || recordSize < 18 || recordSize > WEB_PUSH_RECORD_SIZE) {
    throw new WebPushCryptoError('INVALID_RECORD_SIZE', 'Invalid RFC 8188 record size.');
  }

  const uaPublic = Buffer.from(keyCheck.p256dh, 'base64url');
  const authSecret = Buffer.from(keyCheck.auth, 'base64url');

  const ecdh = crypto.createECDH('prime256v1');
  if (options?.ephemeralPrivateKey) {
    ecdh.setPrivateKey(options.ephemeralPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey(undefined, 'uncompressed');
  if (asPublic.length !== 65 || asPublic[0] !== 0x04) {
    throw new WebPushCryptoError('EPHEMERAL_KEY_ERROR', 'Failed to generate uncompressed P-256 key.');
  }

  let ecdhSecret: Buffer;
  try {
    ecdhSecret = ecdh.computeSecret(uaPublic);
  } catch {
    throw new WebPushCryptoError(
      'INVALID_SUBSCRIBER_KEYS',
      'Subscriber p256dh public key is not a valid point on the P-256 curve.'
    );
  }

  const salt = options?.salt ?? crypto.randomBytes(16);
  if (salt.length !== 16) {
    throw new WebPushCryptoError('INVALID_SALT', 'RFC 8188 encryption salt must be 16 bytes.');
  }

  // RFC 8291 §3.3 Key Derivation
  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, NONCE_INFO, 12));

  // RFC 8188 §2 Single Final Record (delimiter byte 0x02)
  const paddedPlaintext = Buffer.concat([plaintextBuf, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encryptedRecord = Buffer.concat([cipher.update(paddedPlaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 §2.1 Header (86 bytes)
  const header = Buffer.alloc(16 + 4 + 1 + 65);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  const ciphertext = Buffer.concat([header, encryptedRecord, authTag]);

  return {
    ciphertext,
    contentEncoding: 'aes128gcm',
    salt,
    serverPublicKey: asPublic,
  };
}
