/**
 * Dedicated Web Push Subscription Encryption Service (Phase 2A)
 *
 * Implements strict authenticated encryption at rest for Web Push subscription
 * material (`endpoint`, `p256dh`, `auth`) using Node.js native crypto AES-256-GCM.
 *
 * Envelope Format:
 *   enc:v1:<keyId>:<base64-payload>
 * Payload:
 *   12-byte random IV + 16-byte authentication tag + ciphertext
 *
 * Security Invariants:
 * 1. Dedicated Key Ring: Uses PUSH_ENCRYPTION_KEY, PUSH_ACTIVE_KEY_ID, and PUSH_HISTORICAL_KEYS.
 *    Zero fallback to SESSION_SECRET or BANK_ENCRYPTION_KEY.
 * 2. Strict Ciphertext-Only Decryption: Never returns unencrypted plaintext values.
 * 3. TEXT-Column Capacity: Enforces a 4096-character ciphertext ceiling (supporting
 *    push endpoint URLs up to 2048 bytes as well as p256dh and auth keys).
 * 4. Fresh 96-bit IV on every write + 128-bit GCM authentication tag verified on decrypt.
 * 5. Key Rotation: Supports versioned key IDs (e.g., k1 -> k2 -> k3) via PUSH_HISTORICAL_KEYS.
 * 6. Fail-Closed in Production: Refuses to boot/encrypt/decrypt without a valid 64-hex PUSH_ENCRYPTION_KEY.
 */

import crypto from 'crypto';

export const PUSH_ENVELOPE_VERSION = 'v1';
export const PUSH_DEFAULT_KEY_ID = 'k1';
export const PUSH_CRYPTO_MAX_ENVELOPE_LENGTH = 4096;

const KEY_ID_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;
const HEX_256_BIT_REGEX = /^[0-9a-fA-F]{64}$/;
const BASE64_PAYLOAD_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

// Isolated deterministic key used exclusively in development / unit tests when PUSH_ENCRYPTION_KEY is omitted.
// Never permitted when NODE_ENV === 'production'.
const DEV_TEST_PUSH_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

export class PushSubscriptionCryptoError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PushSubscriptionCryptoError';
    this.code = code;
  }
}

export interface EncryptedPushSubscriptionMaterial {
  endpointHash: string;
  endpoint: string;
  p256dhEncrypted: string;
  authEncrypted: string;
  encryptionKeyVersion: string;
}

export interface DecryptedPushSubscriptionMaterial {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * Computes canonical lowercase 64-character SHA-256 hex digest of a push endpoint URL.
 */
export function hashPushEndpoint(endpoint: string): string {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw new PushSubscriptionCryptoError(
      'PUSH_CRYPTO_INVALID_INPUT',
      'Push endpoint must be a non-empty string to hash.'
    );
  }
  return crypto.createHash('sha256').update(endpoint.trim(), 'utf8').digest('hex');
}

export class PushSubscriptionCryptoService {
  private static activeKeyId: string = PUSH_DEFAULT_KEY_ID;
  private static keyRing: Map<string, Buffer> = new Map();
  private static initialized: boolean = false;

  /**
   * Initializes the dedicated Push encryption key ring from explicit arguments
   * or PUSH_ENCRYPTION_KEY / PUSH_ACTIVE_KEY_ID / PUSH_HISTORICAL_KEYS.
   */
  public static init(
    customActiveKeyHex?: string,
    historicalKeys?: Record<string, string>,
    activeKeyId?: string
  ): void {
    this.keyRing.clear();

    let primaryKeyHex = customActiveKeyHex ?? process.env.PUSH_ENCRYPTION_KEY;

    if (!primaryKeyHex || primaryKeyHex.trim() === '') {
      if (process.env.NODE_ENV === 'production') {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_KEY_REQUIRED',
          '[SECURITY VIOLATION] PUSH_ENCRYPTION_KEY is required in production mode. Zero fallback to SESSION_SECRET or BANK_ENCRYPTION_KEY.'
        );
      }
      primaryKeyHex = DEV_TEST_PUSH_KEY_HEX;
    }

    const cleanHex = primaryKeyHex.trim();
    if (!HEX_256_BIT_REGEX.test(cleanHex)) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_KEY',
        `[SECURITY VIOLATION] PUSH_ENCRYPTION_KEY must be exactly 64 hexadecimal characters (256 bits). Received length: ${cleanHex.length}.`
      );
    }

    const effectiveActiveId = (
      activeKeyId ??
      process.env.PUSH_ACTIVE_KEY_ID ??
      PUSH_DEFAULT_KEY_ID
    ).trim();
    if (!KEY_ID_REGEX.test(effectiveActiveId)) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_KEY_ID',
        `[SECURITY VIOLATION] PUSH_ACTIVE_KEY_ID "${effectiveActiveId}" is invalid. Must be 1-32 characters matching [a-zA-Z0-9_-].`
      );
    }

    this.activeKeyId = effectiveActiveId;
    this.keyRing.set(effectiveActiveId, Buffer.from(cleanHex, 'hex'));

    let histKeysMap: Record<string, string> = {};
    if (historicalKeys && typeof historicalKeys === 'object' && !Array.isArray(historicalKeys)) {
      histKeysMap = historicalKeys;
    } else if (process.env.PUSH_HISTORICAL_KEYS && process.env.PUSH_HISTORICAL_KEYS.trim() !== '') {
      try {
        const parsed = JSON.parse(process.env.PUSH_HISTORICAL_KEYS.trim());
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('Not a JSON object');
        }
        histKeysMap = parsed as Record<string, string>;
      } catch {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_INVALID_HISTORICAL_KEYS',
          '[SECURITY VIOLATION] PUSH_HISTORICAL_KEYS must be a valid JSON object mapping key IDs to 64-hex strings.'
        );
      }
    }

    for (const [keyId, hex] of Object.entries(histKeysMap)) {
      if (!KEY_ID_REGEX.test(keyId)) {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_INVALID_KEY_ID',
          `[SECURITY VIOLATION] Historical push key ID "${keyId}" is invalid. Must be 1-32 characters matching [a-zA-Z0-9_-].`
        );
      }
      if (typeof hex !== 'string' || !HEX_256_BIT_REGEX.test(hex.trim())) {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_INVALID_KEY',
          `[SECURITY VIOLATION] Historical push key "${keyId}" must be exactly 64 hexadecimal characters (256 bits).`
        );
      }
      if (keyId === effectiveActiveId && hex.trim().toLowerCase() !== cleanHex.toLowerCase()) {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_KEY_CONFLICT',
          `[SECURITY VIOLATION] Historical push key ID "${keyId}" conflicts with PUSH_ACTIVE_KEY_ID with different key material.`
        );
      }
      this.keyRing.set(keyId, Buffer.from(hex.trim(), 'hex'));
    }

    this.initialized = true;
  }

  public static getActiveKeyId(): string {
    this.ensureInitialized();
    return this.activeKeyId;
  }

  public static getRegisteredKeyIds(): string[] {
    this.ensureInitialized();
    return Array.from(this.keyRing.keys());
  }

  public static resetKeyRingForTesting(): void {
    this.keyRing.clear();
    this.initialized = false;
    this.activeKeyId = PUSH_DEFAULT_KEY_ID;
  }

  public static registerKey(
    keyId: string,
    keyHexOrBuf: string | Buffer,
    makeActive: boolean = false
  ): void {
    if (!KEY_ID_REGEX.test(keyId)) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_KEY_ID',
        `[SECURITY VIOLATION] Push key ID "${keyId}" is invalid. Must be 1-32 characters matching [a-zA-Z0-9_-].`
      );
    }

    let buf: Buffer;
    if (Buffer.isBuffer(keyHexOrBuf)) {
      if (keyHexOrBuf.length !== 32) {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_INVALID_KEY',
          `[SECURITY VIOLATION] Push key "${keyId}" buffer must be exactly 32 bytes.`
        );
      }
      buf = Buffer.from(keyHexOrBuf);
    } else {
      const cleanHex = keyHexOrBuf.trim();
      if (!HEX_256_BIT_REGEX.test(cleanHex)) {
        throw new PushSubscriptionCryptoError(
          'PUSH_CRYPTO_INVALID_KEY',
          `[SECURITY VIOLATION] Push key "${keyId}" must be a 64-character hexadecimal string.`
        );
      }
      buf = Buffer.from(cleanHex, 'hex');
    }

    this.keyRing.set(keyId, buf);
    this.initialized = true;
    if (makeActive) {
      this.activeKeyId = keyId;
    }
  }

  private static ensureInitialized(): void {
    if (!this.initialized || this.keyRing.size === 0) {
      this.init();
    }
  }

  public static isEncrypted(value: string | null | undefined): boolean {
    if (typeof value !== 'string') return false;
    return value.startsWith(`enc:${PUSH_ENVELOPE_VERSION}:`);
  }

  public static extractEnvelopeKeyId(value: string | null | undefined): string | null {
    if (typeof value !== 'string' || !value.startsWith(`enc:${PUSH_ENVELOPE_VERSION}:`)) {
      return null;
    }
    const parts = value.split(':');
    if (parts.length !== 4 || parts[0] !== 'enc' || parts[1] !== PUSH_ENVELOPE_VERSION) {
      return null;
    }
    if (!parts[2] || !KEY_ID_REGEX.test(parts[2]) || !parts[3]) {
      return null;
    }
    return parts[2];
  }

  public static isEncryptedWithActiveKey(value: string | null | undefined): boolean {
    if (typeof value !== 'string') return false;
    this.ensureInitialized();
    return value.startsWith(`enc:${PUSH_ENVELOPE_VERSION}:${this.activeKeyId}:`);
  }

  public static getEnvelopeStatus(value: string | null | undefined): {
    category:
      | 'EMPTY'
      | 'PLAINTEXT'
      | 'ACTIVE_KEY'
      | 'HISTORICAL_KEY'
      | 'UNKNOWN_KEY'
      | 'UNSUPPORTED_VERSION'
      | 'MALFORMED';
    keyId: string | null;
  } {
    if (value === null || value === undefined || value === '') {
      return { category: 'EMPTY', keyId: null };
    }
    const str = String(value);
    if (!str.startsWith('enc:')) {
      return { category: 'PLAINTEXT', keyId: null };
    }
    if (!str.startsWith(`enc:${PUSH_ENVELOPE_VERSION}:`)) {
      return { category: 'UNSUPPORTED_VERSION', keyId: null };
    }
    const parts = str.split(':');
    if (
      parts.length !== 4 ||
      parts[0] !== 'enc' ||
      parts[1] !== PUSH_ENVELOPE_VERSION ||
      !parts[2] ||
      !KEY_ID_REGEX.test(parts[2]) ||
      !parts[3]
    ) {
      return { category: 'MALFORMED', keyId: null };
    }
    const keyId = parts[2];
    this.ensureInitialized();
    if (keyId === this.activeKeyId) {
      return { category: 'ACTIVE_KEY', keyId };
    }
    if (this.keyRing.has(keyId)) {
      return { category: 'HISTORICAL_KEY', keyId };
    }
    return { category: 'UNKNOWN_KEY', keyId };
  }

  /**
   * Encrypts non-empty plaintext using AES-256-GCM with a fresh 12-byte IV.
   * Enforces strict 4096-character ciphertext envelope ceiling.
   */
  public static encrypt(plaintext: string): string {
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_INPUT',
        'Plaintext value for push subscription encryption must be a non-empty string.'
      );
    }

    this.ensureInitialized();
    const key = this.keyRing.get(this.activeKeyId);
    if (!key) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_KEY_MISSING',
        `Active push encryption key "${this.activeKeyId}" not found in key ring.`
      );
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag(); // 16 bytes (128-bit GCM auth tag)

    const binaryBundle = Buffer.concat([iv, tag, ciphertext]);
    const base64Payload = binaryBundle.toString('base64');
    const envelope = `enc:${PUSH_ENVELOPE_VERSION}:${this.activeKeyId}:${base64Payload}`;

    if (envelope.length > PUSH_CRYPTO_MAX_ENVELOPE_LENGTH) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_ENVELOPE_TOO_LARGE',
        `Ciphertext envelope exceeds maximum length of ${PUSH_CRYPTO_MAX_ENVELOPE_LENGTH} characters (received ${envelope.length}).`
      );
    }

    return envelope;
  }

  /**
   * Strictly decrypts a versioned AES-256-GCM envelope.
   * NEVER falls back to returning plaintext — rejects unencrypted, malformed,
   * oversized, unknown-key, or tampered values fail-closed.
   */
  public static decrypt(storedValue: string): string {
    if (typeof storedValue !== 'string' || storedValue.length === 0) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_ENVELOPE',
        'Encrypted push subscription value must be a non-empty ciphertext envelope.'
      );
    }

    if (storedValue.length > PUSH_CRYPTO_MAX_ENVELOPE_LENGTH) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_ENVELOPE_TOO_LARGE',
        `Encrypted push subscription envelope exceeds maximum length of ${PUSH_CRYPTO_MAX_ENVELOPE_LENGTH} characters.`
      );
    }

    if (!storedValue.startsWith('enc:')) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_PLAINTEXT_REJECTED',
        'Unencrypted plaintext push subscription material is strictly rejected.'
      );
    }

    if (!storedValue.startsWith(`enc:${PUSH_ENVELOPE_VERSION}:`)) {
      const parts = storedValue.split(':');
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_UNSUPPORTED_VERSION',
        `Unsupported push encryption envelope version "${parts[1] || 'unknown'}". Only "${PUSH_ENVELOPE_VERSION}" is supported.`
      );
    }

    const parts = storedValue.split(':');
    if (parts.length !== 4 || parts[0] !== 'enc' || parts[1] !== PUSH_ENVELOPE_VERSION) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_ENVELOPE',
        'Malformed push ciphertext envelope structure.'
      );
    }

    const keyId = parts[2];
    const base64Payload = parts[3];

    if (!keyId || !KEY_ID_REGEX.test(keyId)) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_INVALID_KEY_ID',
        'Malformed key ID in push ciphertext envelope.'
      );
    }

    if (!base64Payload || base64Payload.length % 4 !== 0 || !BASE64_PAYLOAD_REGEX.test(base64Payload)) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_CORRUPTED_PAYLOAD',
        'Corrupted Base64 payload in push ciphertext envelope.'
      );
    }

    this.ensureInitialized();
    const key = this.keyRing.get(keyId);
    if (!key) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_UNKNOWN_KEY',
        `Unknown push encryption key ID "${keyId}". Register the historical key in PUSH_HISTORICAL_KEYS to decrypt.`
      );
    }

    const binaryBundle = Buffer.from(base64Payload, 'base64');
    // Must contain 12B IV + 16B tag + at least 1B ciphertext
    if (binaryBundle.length < 29) {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_CORRUPTED_PAYLOAD',
        'Push ciphertext payload is truncated or corrupted.'
      );
    }

    const iv = binaryBundle.subarray(0, 12);
    const tag = binaryBundle.subarray(12, 28);
    const ciphertext = binaryBundle.subarray(28);

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      throw new PushSubscriptionCryptoError(
        'PUSH_CRYPTO_AUTH_FAILED',
        'Push decryption authentication failed: ciphertext or GCM auth tag was tampered with or corrupted.'
      );
    }
  }

  /**
   * Encrypts endpoint, p256dh, and auth together under the active key ID and returns
   * canonical endpointHash + encryptionKeyVersion ready for persistence.
   */
  public static encryptSubscriptionMaterial(input: {
    endpoint: string;
    p256dh: string;
    auth: string;
  }): EncryptedPushSubscriptionMaterial {
    const trimmedEndpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
    const trimmedP256dh = typeof input.p256dh === 'string' ? input.p256dh.trim() : '';
    const trimmedAuth = typeof input.auth === 'string' ? input.auth.trim() : '';

    const endpointHash = hashPushEndpoint(trimmedEndpoint);
    const endpoint = this.encrypt(trimmedEndpoint);
    const p256dhEncrypted = this.encrypt(trimmedP256dh);
    const authEncrypted = this.encrypt(trimmedAuth);
    const encryptionKeyVersion = this.getActiveKeyId();

    return {
      endpointHash,
      endpoint,
      p256dhEncrypted,
      authEncrypted,
      encryptionKeyVersion,
    };
  }

  /**
   * Strictly decrypts persisted push subscription material for Web Push delivery.
   */
  public static decryptSubscriptionMaterial(stored: {
    endpoint: string;
    p256dhEncrypted: string;
    authEncrypted: string;
  }): DecryptedPushSubscriptionMaterial {
    return {
      endpoint: this.decrypt(stored.endpoint),
      p256dh: this.decrypt(stored.p256dhEncrypted),
      auth: this.decrypt(stored.authEncrypted),
    };
  }
}
