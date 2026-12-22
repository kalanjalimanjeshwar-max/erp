import { EncryptionService } from './encryption.service.js';
import { DOCUMENT_BRANDING_SNAPSHOT_PREFIX } from '../../shared/branding.js';

/**
 * Backup Bank-Secret Portability Bridge (Phase 11B)
 *
 * Bridges CoreERP's instance-bound `BANK_ENCRYPTION_KEY` fields into a portable,
 * archive-internal representation so a company backup can be restored onto a
 * freshly installed CoreERP instance with a completely new `BANK_ENCRYPTION_KEY`.
 *
 * Covers ALL 4 encrypted database surfaces verified in Phase 11A:
 *   1. `CompanyBankAccount` (`accountNumber`, `routingCode`, `swiftBic`, `iban`, `upiId`)
 *   2. `CompanySetting` where `key === 'COMPANY_BANK_DETAILS_V1'` (`accountNumberEnc`, `upiIdEnc`)
 *   3. `CompanySetting` where `key.startsWith('DOC_BRANDING_SNAPSHOT:')` (`bankDetails.accountNumberEnc`, `bankDetails.upiIdEnc`)
 *   4. `CompanySettingsChangeRequest` where `payload.type === 'COMPANY_BANK_DETAILS'` (`payload.bankDetailsRecord.accountNumberEnc`, `payload.bankDetailsRecord.upiIdEnc`)
 *
 * Security Invariants:
 * - Does NOT modify `EncryptionService` behaviour.
 * - Replaces encrypted values in ordinary exported NDJSON rows with deterministic
 *   placeholder tokens (`__BACKUP_SECRET_REF__:...`) so decrypted secrets NEVER appear
 *   in ordinary JSON/NDJSON table files, logs, or temp files.
 * - Decrypted values live ONLY in the in-memory `PortableBankSecretsPayload` object
 *   which is streamed directly into the AES-256-GCM encrypted `secrets/bank-secrets.json` entry.
 * - Fails closed on undecryptable ciphertexts so backups never silently drop or corrupt bank secrets.
 */

export const BACKUP_SECRET_REF_PREFIX = '__BACKUP_SECRET_REF__:';
export const COMPANY_BANK_DETAILS_SETTING_KEY = 'COMPANY_BANK_DETAILS_V1';

export type BankSecretSurface =
  | 'CompanyBankAccount'
  | 'CompanySetting:COMPANY_BANK_DETAILS_V1'
  | 'CompanySetting:DOC_BRANDING_SNAPSHOT'
  | 'CompanySettingsChangeRequest:COMPANY_BANK_DETAILS';

export interface PortableBankSecretEntry {
  refId: string;
  surface: BankSecretSurface;
  recordId: string;
  fieldPath: string;
  plaintext: string;
  sourceWasEncrypted: boolean;
}

export interface PortableBankSecretsPayload {
  version: 1;
  companyId: string;
  secretCount: number;
  secrets: Record<string, PortableBankSecretEntry>;
}

export class BackupSecretBridgeError extends Error {
  public readonly code: 'SECRET_DECRYPT_FAILED' | 'SECRET_REENCRYPT_FAILED' | 'SECRET_REF_MISSING';
  public readonly statusCode: number;

  constructor(
    code: 'SECRET_DECRYPT_FAILED' | 'SECRET_REENCRYPT_FAILED' | 'SECRET_REF_MISSING',
    message: string,
    statusCode = 500
  ) {
    super(message);
    this.name = 'BackupSecretBridgeError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const COMPANY_BANK_ACCOUNT_SECRET_FIELDS = [
  'accountNumber',
  'routingCode',
  'swiftBic',
  'iban',
  'upiId',
] as const;

function buildSecretRef(surface: BankSecretSurface, recordId: string, fieldPath: string): string {
  return `${BACKUP_SECRET_REF_PREFIX}${surface}:${recordId}:${fieldPath}`;
}

function decryptOrCaptureField(params: {
  surface: BankSecretSurface;
  recordId: string;
  fieldPath: string;
  rawValue: string;
  requireEncryptedEnvelope: boolean;
  secrets: Record<string, PortableBankSecretEntry>;
}): string {
  const { surface, recordId, fieldPath, rawValue, requireEncryptedEnvelope, secrets } = params;
  const isEnc = EncryptionService.isEncrypted(rawValue);

  if (requireEncryptedEnvelope && !isEnc) {
    throw new BackupSecretBridgeError(
      'SECRET_DECRYPT_FAILED',
      `Expected encrypted bank envelope at ${surface} (${recordId}.${fieldPath}), but found unexpected format.`
    );
  }

  let plaintext: string;
  if (isEnc) {
    try {
      const decrypted = EncryptionService.decrypt(rawValue);
      if (decrypted === null) {
        throw new Error('Decrypted secret was null');
      }
      plaintext = decrypted;
    } catch {
      // Never include raw ciphertext or key material in error messages
      throw new BackupSecretBridgeError(
        'SECRET_DECRYPT_FAILED',
        `Unable to decrypt bank secret at ${surface} (${recordId}.${fieldPath}) with the active/historical BANK_ENCRYPTION_KEY ring.`
      );
    }
  } else {
    plaintext = rawValue;
  }

  const refId = buildSecretRef(surface, recordId, fieldPath);
  secrets[refId] = {
    refId,
    surface,
    recordId,
    fieldPath,
    plaintext,
    sourceWasEncrypted: isEnc,
  };
  return refId;
}

function reencryptIfSecretRef(
  value: unknown,
  secretsPayload: PortableBankSecretsPayload,
  contextLabel: string
): unknown {
  if (typeof value !== 'string' || !value.startsWith(BACKUP_SECRET_REF_PREFIX)) {
    return value;
  }
  const secretEntry = secretsPayload.secrets[value];
  if (!secretEntry) {
    throw new BackupSecretBridgeError(
      'SECRET_REF_MISSING',
      `Missing portable bank secret entry for reference at ${contextLabel}.`,
      400
    );
  }
  try {
    const encrypted = EncryptionService.encrypt(secretEntry.plaintext);
    if (!encrypted) {
      throw new Error('Encrypted value was null');
    }
    return encrypted;
  } catch {
    throw new BackupSecretBridgeError(
      'SECRET_REENCRYPT_FAILED',
      `Failed to re-encrypt portable bank secret at ${contextLabel} with the target BANK_ENCRYPTION_KEY.`
    );
  }
}

export class BackupSecretBridge {
  static createEmptyPayload(companyId: string): PortableBankSecretsPayload {
    return {
      version: 1,
      companyId,
      secretCount: 0,
      secrets: {},
    };
  }

  /**
   * Extracts and scrubs bank secrets from a single exported model's serialized rows.
   * Returns cloned sanitized rows (never mutates caller inputs) and records decrypted
   * secrets into `payload` (which is encrypted inside `secrets/bank-secrets.json`).
   */
  static extractFromModelRows(
    modelName: string,
    rows: Record<string, unknown>[],
    payload: PortableBankSecretsPayload
  ): Record<string, unknown>[] {
    if (modelName === 'CompanyBankAccount') {
      return rows.map((row) => this.extractFromCompanyBankAccount(row, payload));
    }
    if (modelName === 'CompanySetting') {
      return rows.map((row) => this.extractFromCompanySetting(row, payload));
    }
    if (modelName === 'CompanySettingsChangeRequest') {
      return rows.map((row) => this.extractFromSettingsChangeRequest(row, payload));
    }
    return rows;
  }

  /**
   * Re-encrypts placeholder references back into fresh `EncryptionService.encrypt()`
   * ciphertexts bound to the target instance's active `BANK_ENCRYPTION_KEY`.
   * Used during verification / Phase 11C restore for full key portability across installations.
   */
  static reencryptModelRowsForTarget(
    modelName: string,
    rows: Record<string, unknown>[],
    payload: PortableBankSecretsPayload
  ): Record<string, unknown>[] {
    if (modelName === 'CompanyBankAccount') {
      return rows.map((row) => this.reencryptCompanyBankAccount(row, payload));
    }
    if (modelName === 'CompanySetting') {
      return rows.map((row) => this.reencryptCompanySetting(row, payload));
    }
    if (modelName === 'CompanySettingsChangeRequest') {
      return rows.map((row) => this.reencryptSettingsChangeRequest(row, payload));
    }
    return rows;
  }

  private static extractFromCompanyBankAccount(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const cloned = { ...row };
    const recordId = String(row.id || 'unknown');

    for (const field of COMPANY_BANK_ACCOUNT_SECRET_FIELDS) {
      const val = cloned[field];
      if (typeof val === 'string' && val.length > 0) {
        // Legacy unencrypted rows may exist prior to key backfill; capture & scrub them too.
        cloned[field] = decryptOrCaptureField({
          surface: 'CompanyBankAccount',
          recordId,
          fieldPath: field,
          rawValue: val,
          requireEncryptedEnvelope: false,
          secrets: payload.secrets,
        });
      }
    }

    payload.secretCount = Object.keys(payload.secrets).length;
    return cloned;
  }

  private static extractFromCompanySetting(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const key = typeof row.key === 'string' ? row.key : '';
    const value = typeof row.value === 'string' ? row.value : '';
    const recordId = String(row.id || key || 'unknown');

    if (key === COMPANY_BANK_DETAILS_SETTING_KEY && value.trim().length > 0) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(value) as Record<string, unknown>;
      } catch {
        throw new BackupSecretBridgeError(
          'SECRET_DECRYPT_FAILED',
          `Malformed JSON in CompanySetting ${COMPANY_BANK_DETAILS_SETTING_KEY} (${recordId}).`
        );
      }
      const next = { ...parsed };
      if (typeof next.accountNumberEnc === 'string' && next.accountNumberEnc.trim().length > 0) {
        next.accountNumberEnc = decryptOrCaptureField({
          surface: 'CompanySetting:COMPANY_BANK_DETAILS_V1',
          recordId,
          fieldPath: 'accountNumberEnc',
          rawValue: next.accountNumberEnc.trim(),
          requireEncryptedEnvelope: true,
          secrets: payload.secrets,
        });
      }
      if (typeof next.upiIdEnc === 'string' && next.upiIdEnc.trim().length > 0) {
        next.upiIdEnc = decryptOrCaptureField({
          surface: 'CompanySetting:COMPANY_BANK_DETAILS_V1',
          recordId,
          fieldPath: 'upiIdEnc',
          rawValue: next.upiIdEnc.trim(),
          requireEncryptedEnvelope: true,
          secrets: payload.secrets,
        });
      }
      payload.secretCount = Object.keys(payload.secrets).length;
      return { ...row, value: JSON.stringify(next) };
    }

    if (key.startsWith(DOCUMENT_BRANDING_SNAPSHOT_PREFIX) && value.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new BackupSecretBridgeError(
          'SECRET_DECRYPT_FAILED',
          `Malformed JSON in CompanySetting ${key} (${recordId}).`
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BackupSecretBridgeError(
          'SECRET_DECRYPT_FAILED',
          `Invalid non-object JSON payload in CompanySetting ${key} (${recordId}).`
        );
      }
      const parsedObj = parsed as Record<string, unknown>;

      if (typeof parsedObj.bankDetails === 'object' && parsedObj.bankDetails !== null) {
        const bank = { ...(parsedObj.bankDetails as Record<string, unknown>) };
        let modified = false;

        if (typeof bank.accountNumberEnc === 'string' && bank.accountNumberEnc.trim().length > 0) {
          bank.accountNumberEnc = decryptOrCaptureField({
            surface: 'CompanySetting:DOC_BRANDING_SNAPSHOT',
            recordId,
            fieldPath: 'bankDetails.accountNumberEnc',
            rawValue: bank.accountNumberEnc.trim(),
            requireEncryptedEnvelope: true,
            secrets: payload.secrets,
          });
          modified = true;
        }
        if (typeof bank.upiIdEnc === 'string' && bank.upiIdEnc.trim().length > 0) {
          bank.upiIdEnc = decryptOrCaptureField({
            surface: 'CompanySetting:DOC_BRANDING_SNAPSHOT',
            recordId,
            fieldPath: 'bankDetails.upiIdEnc',
            rawValue: bank.upiIdEnc.trim(),
            requireEncryptedEnvelope: true,
            secrets: payload.secrets,
          });
          modified = true;
        }
        // Defense-in-depth: if a legacy snapshot carried plaintext accountNumber/upiId, scrub into secret bridge too
        if (typeof bank.accountNumber === 'string' && bank.accountNumber.trim().length > 0) {
          bank.accountNumber = decryptOrCaptureField({
            surface: 'CompanySetting:DOC_BRANDING_SNAPSHOT',
            recordId,
            fieldPath: 'bankDetails.accountNumber',
            rawValue: bank.accountNumber.trim(),
            requireEncryptedEnvelope: false,
            secrets: payload.secrets,
          });
          modified = true;
        }
        if (typeof bank.upiId === 'string' && bank.upiId.trim().length > 0) {
          bank.upiId = decryptOrCaptureField({
            surface: 'CompanySetting:DOC_BRANDING_SNAPSHOT',
            recordId,
            fieldPath: 'bankDetails.upiId',
            rawValue: bank.upiId.trim(),
            requireEncryptedEnvelope: false,
            secrets: payload.secrets,
          });
          modified = true;
        }

        if (modified) {
          payload.secretCount = Object.keys(payload.secrets).length;
          return {
            ...row,
            value: JSON.stringify({ ...parsedObj, bankDetails: bank }),
          };
        }
      }
    }

    return row;
  }

  private static extractFromSettingsChangeRequest(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const rawPayload = row.payload;
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      return row;
    }

    const obj = rawPayload as Record<string, unknown>;
    if (obj.type !== 'COMPANY_BANK_DETAILS') {
      return row;
    }

    const bankRecord = obj.bankDetailsRecord;
    if (!bankRecord || typeof bankRecord !== 'object' || Array.isArray(bankRecord)) {
      return row;
    }

    const recordId = String(row.id || 'unknown');
    const nextBankRecord = { ...(bankRecord as Record<string, unknown>) };
    let modified = false;

    if (
      typeof nextBankRecord.accountNumberEnc === 'string' &&
      nextBankRecord.accountNumberEnc.trim().length > 0
    ) {
      nextBankRecord.accountNumberEnc = decryptOrCaptureField({
        surface: 'CompanySettingsChangeRequest:COMPANY_BANK_DETAILS',
        recordId,
        fieldPath: 'payload.bankDetailsRecord.accountNumberEnc',
        rawValue: nextBankRecord.accountNumberEnc.trim(),
        requireEncryptedEnvelope: true,
        secrets: payload.secrets,
      });
      modified = true;
    }

    if (
      typeof nextBankRecord.upiIdEnc === 'string' &&
      nextBankRecord.upiIdEnc.trim().length > 0
    ) {
      nextBankRecord.upiIdEnc = decryptOrCaptureField({
        surface: 'CompanySettingsChangeRequest:COMPANY_BANK_DETAILS',
        recordId,
        fieldPath: 'payload.bankDetailsRecord.upiIdEnc',
        rawValue: nextBankRecord.upiIdEnc.trim(),
        requireEncryptedEnvelope: true,
        secrets: payload.secrets,
      });
      modified = true;
    }

    if (!modified) {
      return row;
    }

    payload.secretCount = Object.keys(payload.secrets).length;
    return {
      ...row,
      payload: {
        ...obj,
        bankDetailsRecord: nextBankRecord,
      },
    };
  }

  private static reencryptCompanyBankAccount(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const cloned = { ...row };
    const recordId = String(row.id || 'unknown');
    for (const field of COMPANY_BANK_ACCOUNT_SECRET_FIELDS) {
      cloned[field] = reencryptIfSecretRef(
        cloned[field],
        payload,
        `CompanyBankAccount.${recordId}.${field}`
      );
    }
    return cloned;
  }

  private static reencryptCompanySetting(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const key = typeof row.key === 'string' ? row.key : '';
    const value = typeof row.value === 'string' ? row.value : '';
    const recordId = String(row.id || key || 'unknown');

    if (key === COMPANY_BANK_DETAILS_SETTING_KEY && value.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new BackupSecretBridgeError(
          'SECRET_REENCRYPT_FAILED',
          `Malformed JSON in CompanySetting ${COMPANY_BANK_DETAILS_SETTING_KEY} (${recordId}) during re-encryption.`
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BackupSecretBridgeError(
          'SECRET_REENCRYPT_FAILED',
          `Invalid non-object JSON in CompanySetting ${COMPANY_BANK_DETAILS_SETTING_KEY} (${recordId}) during re-encryption.`
        );
      }
      const next = { ...(parsed as Record<string, unknown>) };
      next.accountNumberEnc = reencryptIfSecretRef(
        next.accountNumberEnc,
        payload,
        `CompanySetting:${COMPANY_BANK_DETAILS_SETTING_KEY}.${recordId}.accountNumberEnc`
      );
      next.upiIdEnc = reencryptIfSecretRef(
        next.upiIdEnc,
        payload,
        `CompanySetting:${COMPANY_BANK_DETAILS_SETTING_KEY}.${recordId}.upiIdEnc`
      );
      return { ...row, value: JSON.stringify(next) };
    }

    if (key.startsWith(DOCUMENT_BRANDING_SNAPSHOT_PREFIX) && value.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new BackupSecretBridgeError(
          'SECRET_REENCRYPT_FAILED',
          `Malformed JSON in CompanySetting ${key} (${recordId}) during re-encryption.`
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BackupSecretBridgeError(
          'SECRET_REENCRYPT_FAILED',
          `Invalid non-object JSON in CompanySetting ${key} (${recordId}) during re-encryption.`
        );
      }
      const parsedObj = parsed as Record<string, unknown>;
      if (typeof parsedObj.bankDetails === 'object' && parsedObj.bankDetails !== null) {
        const bank = { ...(parsedObj.bankDetails as Record<string, unknown>) };
        bank.accountNumberEnc = reencryptIfSecretRef(
          bank.accountNumberEnc,
          payload,
          `CompanySetting:${key}.bankDetails.accountNumberEnc`
        );
        bank.upiIdEnc = reencryptIfSecretRef(
          bank.upiIdEnc,
          payload,
          `CompanySetting:${key}.bankDetails.upiIdEnc`
        );
        if (typeof bank.accountNumber === 'string' && bank.accountNumber.startsWith(BACKUP_SECRET_REF_PREFIX)) {
          const entry = payload.secrets[bank.accountNumber];
          if (!entry) {
            throw new BackupSecretBridgeError(
              'SECRET_REF_MISSING',
              `Missing portable bank secret entry for legacy snapshot ${key}.bankDetails.accountNumber.`,
              400
            );
          }
          // Upgrade legacy plaintext snapshot field to encrypted envelope when restoring
          bank.accountNumberEnc = EncryptionService.encrypt(entry.plaintext);
          delete bank.accountNumber;
        }
        if (typeof bank.upiId === 'string' && bank.upiId.startsWith(BACKUP_SECRET_REF_PREFIX)) {
          const entry = payload.secrets[bank.upiId];
          if (!entry) {
            throw new BackupSecretBridgeError(
              'SECRET_REF_MISSING',
              `Missing portable bank secret entry for legacy snapshot ${key}.bankDetails.upiId.`,
              400
            );
          }
          bank.upiIdEnc = EncryptionService.encrypt(entry.plaintext);
          delete bank.upiId;
        }
        return {
          ...row,
          value: JSON.stringify({ ...parsedObj, bankDetails: bank }),
        };
      }
    }

    return row;
  }

  private static reencryptSettingsChangeRequest(
    row: Record<string, unknown>,
    payload: PortableBankSecretsPayload
  ): Record<string, unknown> {
    const rawPayload = row.payload;
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      return row;
    }
    const obj = rawPayload as Record<string, unknown>;
    if (obj.type !== 'COMPANY_BANK_DETAILS') {
      return row;
    }
    const bankRecord = obj.bankDetailsRecord;
    if (!bankRecord || typeof bankRecord !== 'object' || Array.isArray(bankRecord)) {
      return row;
    }
    const recordId = String(row.id || 'unknown');
    const nextBankRecord = { ...(bankRecord as Record<string, unknown>) };
    nextBankRecord.accountNumberEnc = reencryptIfSecretRef(
      nextBankRecord.accountNumberEnc,
      payload,
      `CompanySettingsChangeRequest.${recordId}.accountNumberEnc`
    );
    nextBankRecord.upiIdEnc = reencryptIfSecretRef(
      nextBankRecord.upiIdEnc,
      payload,
      `CompanySettingsChangeRequest.${recordId}.upiIdEnc`
    );
    return {
      ...row,
      payload: {
        ...obj,
        bankDetailsRecord: nextBankRecord,
      },
    };
  }
}
