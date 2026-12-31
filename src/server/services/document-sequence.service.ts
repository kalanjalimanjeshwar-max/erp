/**
 * Centralized Document Sequence Engine (Phase 2.2)
 *
 * Provides atomic, concurrency-safe, gap-preventing document numbering for:
 * - INVOICE (e.g. INV-2026-00001)
 * - QUOTATION (e.g. QTN-2026-00001)
 * - RECEIPT (e.g. REC-2026-00001)
 * - JOURNAL_VOUCHER (e.g. JV-2026-00001)
 *
 * Guarantees:
 * 1. Atomicity: Executed inside a PostgreSQL interactive transaction with row-level locks
 *    using INSERT ... ON CONFLICT ... WHERE ("branchId" IS NULL | "branchId" IS NOT NULL)
 *    DO UPDATE SET "lastNumber" = "DocumentNumberSequence"."lastNumber" + 1 RETURNING ...
 * 2. Simultaneous First-Time Initialization: Conflict-safe against partial unique key collisions.
 * 3. Rollback Safety: When executed inside caller's transaction, sequence increment rolls
 *    back atomically if document creation fails.
 * 4. Multi-Tenant & Optional Branch Scoping (D2-A): Unified company-wide counters
 *    (`branchId = null`) by default; optional branch-scoped counters when `branchId` is provided.
 * 5. Bounded Retries: Exponential backoff with jitter on PostgreSQL serialization / conflict errors.
 * 6. Immutability: Once allocated, numbers are deterministic and protected from client override.
 */

import { DocumentNumberType, Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import {
  executeInPgSavepoint,
  isCanonicalUuid,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
} from '../db/tx-safety.js';

export const DEFAULT_DOCUMENT_PREFIXES: Readonly<Record<DocumentNumberType, string>> = Object.freeze({
  INVOICE: 'INV',
  QUOTATION: 'QTN',
  RECEIPT: 'REC',
  JOURNAL_VOUCHER: 'JV',
  EXPENSE_CLAIM: 'EXP',
  CONTRA_VOUCHER: 'CV',
  PAYMENT_VOUCHER: 'PV',
  FINAL_SETTLEMENT: 'FNF',
  FINAL_SETTLEMENT_WRITE_OFF: 'WO',
  EMPLOYEE_RECOVERY_RECEIPT: 'ERR',
});

export const DEFAULT_PADDING_ZEROS = 5;
export const MAX_PADDING_ZEROS = 10;
export const MIN_PADDING_ZEROS = 1;
export const DEFAULT_MAX_RETRIES = 5;
export const BASE_RETRY_DELAY_MS = 25;

export interface AllocateDocumentNumberOptions {
  /** Optional transaction client for atomic document creation + sequence allocation */
  tx?: Prisma.TransactionClient;
  /** Optional owning branch UUID (defaults to null = unified company-wide numbering under D2-A) */
  branchId?: string | null;
  /** Explicit fiscal year string (e.g. "2026" or "2026-2027") or number */
  fiscalYear?: string | number;
  /** Transaction / document date used to resolve fiscal year if fiscalYear not provided */
  date?: Date | string;
  /** Custom prefix override (e.g. "QT" instead of default "QTN") */
  prefix?: string;
  /** Padding width for sequence number (default: 5) */
  paddingZeros?: number;
  /** Maximum retry attempts on concurrency conflict (default: 5) */
  maxRetries?: number;
}

export interface AllocatedDocumentNumber {
  /** Fully formatted document number, e.g. "INV-2026-00001" */
  formattedNumber: string;
  /** The assigned sequence integer (1-indexed) */
  sequenceNumber: number;
  /** Prefix used, e.g. "INV" */
  prefix: string;
  /** Fiscal year used, e.g. "2026" */
  fiscalYear: string;
  /** Target document type */
  documentType: DocumentNumberType;
  /** Owning tenant company UUID */
  companyId: string;
  /** Optional owning branch UUID (null for unified company-wide sequences) */
  branchId?: string | null;
  /** Padding width applied */
  paddingZeros: number;
}

export interface ParsedDocumentNumber {
  prefix: string;
  fiscalYear: string;
  sequenceNumber: number;
  paddedSequence: string;
}

export class DocumentSequenceService {
  /**
   * Validates canonical PostgreSQL UUID format (accepts v1-v7, nil, and seeded UUIDs).
   */
  private static isValidUuid(id: string): boolean {
    return isCanonicalUuid(id);
  }

  /**
   * Validates prefix format: 1-32 characters, uppercase alphanumeric, hyphens, and underscores only.
   */
  public static sanitizePrefix(prefix: string): string {
    const trimmed = (prefix || '').trim().toUpperCase();
    if (!trimmed || !/^[A-Z0-9_-]{1,32}$/.test(trimmed)) {
      throw new Error(
        `[INVALID_PREFIX] Document sequence prefix "${prefix}" is invalid. Must be 1-32 uppercase alphanumeric characters, hyphens, or underscores.`
      );
    }
    return trimmed;
  }

  /**
   * Resolves fiscal year string from explicit parameter, or company FY start month and date.
   */
  public static resolveFiscalYear(
    dateInput?: Date | string,
    customFiscalYear?: string | number,
    fiscalYearStartMonth: number = 1
  ): string {
    if (customFiscalYear !== undefined && customFiscalYear !== null) {
      const fyStr = String(customFiscalYear).trim();
      if (!/^[0-9]{4}(?:-[0-9]{2,4})?$/.test(fyStr)) {
        throw new Error(
          `[INVALID_FISCAL_YEAR] Fiscal year "${customFiscalYear}" is invalid. Expected format YYYY or YYYY-YYYY.`
        );
      }
      return fyStr;
    }

    let year: number;
    let month: number; // 1-indexed (1 = Jan, 12 = Dec)

    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
      const parsed = parseCalendarDate(dateInput, 'date');
      year = parsed.year;
      month = parsed.month;
    } else {
      const d = dateInput instanceof Date ? dateInput : dateInput ? new Date(dateInput) : new Date();
      if (isNaN(d.getTime())) {
        throw new Error(`[INVALID_DATE] Invalid document date provided for sequence allocation: "${dateInput}".`);
      }
      year = d.getUTCFullYear();
      month = d.getUTCMonth() + 1;
    }

    const startMonth = Math.max(1, Math.min(12, Math.floor(fiscalYearStartMonth)));
    if (startMonth === 1) {
      return year.toString();
    }

    if (month < startMonth) {
      return (year - 1).toString();
    }
    return year.toString();
  }

  /**
   * Formats a document number string: {prefix}-{fiscalYear}-{paddedSequence}
   */
  public static formatDocumentNumber(
    prefix: string,
    fiscalYear: string,
    sequenceNumber: number,
    paddingZeros: number = DEFAULT_PADDING_ZEROS
  ): string {
    const cleanPrefix = DocumentSequenceService.sanitizePrefix(prefix);
    const cleanFy = String(fiscalYear).trim();
    const pad = Math.max(MIN_PADDING_ZEROS, Math.min(MAX_PADDING_ZEROS, Math.floor(paddingZeros)));
    const padded = String(sequenceNumber).padStart(pad, '0');
    return `${cleanPrefix}-${cleanFy}-${padded}`;
  }

  /**
   * Parses a formatted document number into its constituent components.
   */
  public static parseDocumentNumber(documentNumber: string): ParsedDocumentNumber | null {
    if (!documentNumber || typeof documentNumber !== 'string') return null;
    const match = documentNumber.trim().match(/^([A-Za-z0-9_-]+)-([0-9]{4}(?:-[0-9]{2,4})?)-([0-9]+)$/);
    if (!match) return null;

    return {
      prefix: match[1],
      fiscalYear: match[2],
      sequenceNumber: parseInt(match[3], 10),
      paddedSequence: match[3],
    };
  }

  /**
   * Allocates the next atomic, sequential document number.
   *
   * Must be called within a database transaction (either passing `options.tx` from caller's
   * document transaction, or creating a standalone transaction) to ensure:
   * 1. No race conditions under concurrent requests.
   * 2. Atomic rollback if document creation fails.
   */
  public static async allocateNextNumber(
    companyId: string,
    documentType: DocumentNumberType,
    options: AllocateDocumentNumberOptions = {}
  ): Promise<AllocatedDocumentNumber> {
    // 1. Multi-Tenant & Optional Branch Validation
    if (!DocumentSequenceService.isValidUuid(companyId)) {
      throw new Error(`[INVALID_TENANT_ID] Valid companyId (UUID) is required for sequence allocation.`);
    }
    const normalizedBranchId = options.branchId === undefined ? null : options.branchId;
    if (normalizedBranchId !== null && !DocumentSequenceService.isValidUuid(normalizedBranchId)) {
      throw new Error(
        `[INVALID_BRANCH_ID] Valid branchId (UUID) is required when branchId is provided for sequence allocation.`
      );
    }

    // 2. Document Type Validation
    const validTypes: DocumentNumberType[] = [
      'INVOICE',
      'QUOTATION',
      'RECEIPT',
      'JOURNAL_VOUCHER',
      'EXPENSE_CLAIM',
      'CONTRA_VOUCHER',
      'PAYMENT_VOUCHER',
      'FINAL_SETTLEMENT',
      'FINAL_SETTLEMENT_WRITE_OFF',
      'EMPLOYEE_RECOVERY_RECEIPT',
    ];
    if (!validTypes.includes(documentType)) {
      throw new Error(
        `[INVALID_DOCUMENT_TYPE] Unsupported document type "${documentType}". Must be one of: ${validTypes.join(', ')}`
      );
    }

    // 3. Prefix Resolution
    const rawPrefix = options.prefix || DEFAULT_DOCUMENT_PREFIXES[documentType];
    const prefix = DocumentSequenceService.sanitizePrefix(rawPrefix);

    // 4. Padding Resolution
    const requestedPadding = options.paddingZeros !== undefined
      ? Math.max(MIN_PADDING_ZEROS, Math.min(MAX_PADDING_ZEROS, Math.floor(options.paddingZeros)))
      : DEFAULT_PADDING_ZEROS;

    // 5. Fiscal Year Resolution
    let fiscalYear: string;
    if (options.fiscalYear !== undefined && options.fiscalYear !== null) {
      fiscalYear = DocumentSequenceService.resolveFiscalYear(undefined, options.fiscalYear);
    } else {
      // Lookup company fiscalYearStartMonth if not explicitly provided.
      // MEDIUM-C: Never silently fall back to January (month 1) when the DB lookup fails —
      // propagate retryable PG concurrency errors directly for outer-tx retry, and wrap
      // non-retryable lookup failures clearly so the outer business transaction aborts safely.
      const client = options.tx || prisma;
      let startMonth = 1;
      if (typeof client?.company?.findUnique === 'function') {
        try {
          const company = await client.company.findUnique({
            where: { id: companyId },
            select: { fiscalYearStartMonth: true },
          });
          if (
            typeof company?.fiscalYearStartMonth === 'number' &&
            Number.isFinite(company.fiscalYearStartMonth) &&
            company.fiscalYearStartMonth >= 1 &&
            company.fiscalYearStartMonth <= 12
          ) {
            startMonth = company.fiscalYearStartMonth;
          }
          // If company genuinely has no configured fiscalYearStartMonth (null/undefined),
          // legitimate calendar-year default (startMonth = 1) applies.
        } catch (err: any) {
          if (isRetryablePgTransactionError(err)) {
            throw err;
          }
          const lookupErr = new Error(
            `[FISCAL_YEAR_LOOKUP_FAILED] Failed to resolve fiscalYearStartMonth for company ${companyId}: ${err instanceof Error ? err.message : String(err)}`
          );
          (lookupErr as { statusCode?: number; code?: string; cause?: unknown }).statusCode = 500;
          (lookupErr as { statusCode?: number; code?: string; cause?: unknown }).code =
            'FISCAL_YEAR_LOOKUP_FAILED';
          (lookupErr as { statusCode?: number; code?: string; cause?: unknown }).cause = err;
          throw lookupErr;
        }
      }
      fiscalYear = DocumentSequenceService.resolveFiscalYear(options.date, undefined, startMonth);
    }

    const maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_MAX_RETRIES);

    // 6. Execute Atomic PostgreSQL Allocation
    //
    // CRITICAL-3 Retry Boundary Semantics:
    // - When `options.tx` is provided (caller-managed transaction):
    //   PostgreSQL immediately aborts the entire transaction on 40001 (serialization_failure)
    //   and 40P01 (deadlock_detected); retrying on the same aborted `tx` always fails with 25P02.
    //   Therefore, 40001/40P01/P2034 MUST propagate immediately to the outer transaction boundary.
    //   For 23505 (subtransaction unique violation), retry inside `options.tx` ONLY when guarded
    //   by a PostgreSQL SAVEPOINT that rolls back cleanly.
    // - When `options.tx` is NOT provided (standalone call):
    //   Retry loop wraps `prisma.$transaction(...)` so every retry opens a fresh PostgreSQL
    //   transaction on a clean state.
    if (options.tx) {
      return DocumentSequenceService.executeInsideCallerTransaction(
        options.tx,
        companyId,
        normalizedBranchId,
        documentType,
        prefix,
        fiscalYear,
        requestedPadding,
        maxRetries
      );
    }

    let attempt = 0;
    while (attempt < maxRetries) {
      attempt++;
      try {
        return await prisma.$transaction(async (tx) => {
          return DocumentSequenceService.executeAtomicUpsertOnce(
            tx,
            companyId,
            normalizedBranchId,
            documentType,
            prefix,
            fiscalYear,
            requestedPadding
          );
        });
      } catch (err: any) {
        const isConflict = isRetryablePgTransactionError(err) || isPgUniqueViolation(err);
        if (isConflict && attempt < maxRetries) {
          const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 20;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        if (isConflict && attempt >= maxRetries) {
          throw new Error(
            `[SEQUENCE_ALLOCATION_EXHAUSTED] Maximum retries (${maxRetries}) exhausted for ${documentType} (${prefix}-${fiscalYear}) in company ${companyId}: ${err?.message || err}`
          );
        }
        throw err;
      }
    }

    throw new Error(
      `[SEQUENCE_ALLOCATION_EXHAUSTED] Unable to allocate sequence number after ${maxRetries} attempts.`
    );
  }

  /**
   * Executes atomic sequence allocation inside an existing caller-managed transaction `tx`.
   * Never retries transaction-aborting errors (40001/40P01/P2034) on an aborted `tx`.
   * Only retries 23505 when a PostgreSQL SAVEPOINT cleanly rolls back the failed statement.
   */
  private static async executeInsideCallerTransaction(
    tx: Prisma.TransactionClient,
    companyId: string,
    branchId: string | null,
    documentType: DocumentNumberType,
    prefix: string,
    fiscalYear: string,
    paddingZeros: number,
    maxRetries: number
  ): Promise<AllocatedDocumentNumber> {
    const canUseSavepoint = typeof (tx as any)?.$executeRawUnsafe === 'function';

    if (!canUseSavepoint) {
      return DocumentSequenceService.executeAtomicUpsertOnce(
        tx,
        companyId,
        branchId,
        documentType,
        prefix,
        fiscalYear,
        paddingZeros
      );
    }

    let attempt = 0;
    while (attempt < maxRetries) {
      attempt++;
      const outcome = await executeInPgSavepoint(tx, 'coreerp_doc_seq_upsert', () =>
        DocumentSequenceService.executeAtomicUpsertOnce(
          tx,
          companyId,
          branchId,
          documentType,
          prefix,
          fiscalYear,
          paddingZeros
        )
      );

      if (outcome.ok && outcome.value) {
        return outcome.value;
      }

      // 40001 / 40P01 / P2034 abort the entire PostgreSQL transaction — propagate immediately
      // to the caller's outer transaction boundary so the whole transaction can be retried cleanly.
      if (!outcome.rolledBack || !isPgUniqueViolation(outcome.error)) {
        throw outcome.error;
      }

      if (attempt < maxRetries) {
        const delay = BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 20;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      const errMsg =
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      throw new Error(
        `[SEQUENCE_ALLOCATION_EXHAUSTED] Maximum retries (${maxRetries}) exhausted for ${documentType} (${prefix}-${fiscalYear}) in company ${companyId}: ${errMsg}`
      );
    }

    throw new Error(
      `[SEQUENCE_ALLOCATION_EXHAUSTED] Unable to allocate sequence number after ${maxRetries} attempts.`
    );
  }

  /**
   * Single atomic SQL upsert attempt with row-level lock (`INSERT ... ON CONFLICT DO UPDATE RETURNING`).
   */
  private static async executeAtomicUpsertOnce(
    tx: Prisma.TransactionClient,
    companyId: string,
    branchId: string | null,
    documentType: DocumentNumberType,
    prefix: string,
    fiscalYear: string,
    paddingZeros: number
  ): Promise<AllocatedDocumentNumber> {
    // Atomic PostgreSQL INSERT ... ON CONFLICT DO UPDATE RETURNING targeting partial unique indexes:
    // - branchId IS NULL:  "DocumentNumberSequence_companyId_shared_key"
    // - branchId IS NOT NULL: "DocumentNumberSequence_companyId_branchId_key"
    type UpsertRow = {
      id: string;
      companyId: string;
      branchId?: string | null;
      documentType: string;
      prefix: string;
      fiscalYear: string;
      lastNumber: number | bigint;
      paddingZeros: number | null;
    };

    const result =
      branchId === null
        ? await tx.$queryRaw<UpsertRow[]>`
            INSERT INTO "DocumentNumberSequence" (
              "id",
              "companyId",
              "branchId",
              "documentType",
              "prefix",
              "fiscalYear",
              "lastNumber",
              "paddingZeros",
              "createdAt",
              "updatedAt"
            )
            VALUES (
              gen_random_uuid(),
              ${companyId}::uuid,
              NULL,
              ${documentType}::"DocumentNumberType",
              ${prefix},
              ${fiscalYear},
              1,
              ${paddingZeros},
              CURRENT_TIMESTAMP,
              CURRENT_TIMESTAMP
            )
            ON CONFLICT ("companyId", "documentType", "prefix", "fiscalYear")
            WHERE "branchId" IS NULL
            DO UPDATE SET
              "lastNumber" = "DocumentNumberSequence"."lastNumber" + 1,
              "updatedAt" = CURRENT_TIMESTAMP
            RETURNING
              "id",
              "companyId",
              "branchId",
              "documentType",
              "prefix",
              "fiscalYear",
              "lastNumber",
              "paddingZeros";
          `
        : await tx.$queryRaw<UpsertRow[]>`
            INSERT INTO "DocumentNumberSequence" (
              "id",
              "companyId",
              "branchId",
              "documentType",
              "prefix",
              "fiscalYear",
              "lastNumber",
              "paddingZeros",
              "createdAt",
              "updatedAt"
            )
            VALUES (
              gen_random_uuid(),
              ${companyId}::uuid,
              ${branchId}::uuid,
              ${documentType}::"DocumentNumberType",
              ${prefix},
              ${fiscalYear},
              1,
              ${paddingZeros},
              CURRENT_TIMESTAMP,
              CURRENT_TIMESTAMP
            )
            ON CONFLICT ("companyId", "branchId", "documentType", "prefix", "fiscalYear")
            WHERE "branchId" IS NOT NULL
            DO UPDATE SET
              "lastNumber" = "DocumentNumberSequence"."lastNumber" + 1,
              "updatedAt" = CURRENT_TIMESTAMP
            RETURNING
              "id",
              "companyId",
              "branchId",
              "documentType",
              "prefix",
              "fiscalYear",
              "lastNumber",
              "paddingZeros";
          `;

    if (!result || result.length === 0) {
      throw new Error('[SEQUENCE_ALLOCATION_FAILED] Database returned 0 rows on atomic sequence upsert.');
    }

    const row = result[0];
    const assignedNumber = Number(row.lastNumber);
    const resolvedPadding = row.paddingZeros !== null && row.paddingZeros !== undefined
      ? Number(row.paddingZeros)
      : paddingZeros;
    const resolvedBranchId = row.branchId !== undefined ? row.branchId : branchId;

    const formatted = DocumentSequenceService.formatDocumentNumber(
      prefix,
      fiscalYear,
      assignedNumber,
      resolvedPadding
    );

    return {
      formattedNumber: formatted,
      sequenceNumber: assignedNumber,
      prefix,
      fiscalYear,
      documentType,
      companyId,
      branchId: resolvedBranchId ?? null,
      paddingZeros: resolvedPadding,
    };
  }

  /**
   * Read-only inspection of current sequence counter for a company, document type, and optional branch.
   * Does NOT increment or mutate sequence counters.
   */
  public static async getSequenceStatus(
    companyId: string,
    documentType: DocumentNumberType,
    prefix?: string,
    fiscalYear?: string,
    tx?: Prisma.TransactionClient,
    branchId?: string | null
  ) {
    if (!DocumentSequenceService.isValidUuid(companyId)) {
      throw new Error(`[INVALID_TENANT_ID] Valid companyId (UUID) is required.`);
    }
    const resolvedBranchId = branchId === undefined ? null : branchId;
    if (resolvedBranchId !== null && !DocumentSequenceService.isValidUuid(resolvedBranchId)) {
      throw new Error(`[INVALID_BRANCH_ID] Valid branchId (UUID) is required when branchId is provided.`);
    }

    const client = tx || prisma;
    const targetPrefix = prefix ? DocumentSequenceService.sanitizePrefix(prefix) : DEFAULT_DOCUMENT_PREFIXES[documentType];
    const targetFy = fiscalYear ? String(fiscalYear).trim() : DocumentSequenceService.resolveFiscalYear();

    return client.documentNumberSequence.findFirst({
      where: {
        companyId,
        branchId: resolvedBranchId,
        documentType,
        prefix: targetPrefix,
        fiscalYear: targetFy,
      },
    });
  }

  /**
   * Lists all active sequence counters for a tenant company (Administrative inspection).
   */
  public static async listCompanySequences(companyId: string, tx?: Prisma.TransactionClient) {
    if (!DocumentSequenceService.isValidUuid(companyId)) {
      throw new Error(`[INVALID_TENANT_ID] Valid companyId (UUID) is required.`);
    }

    const client = tx || prisma;
    return client.documentNumberSequence.findMany({
      where: { companyId },
      orderBy: [{ documentType: 'asc' }, { fiscalYear: 'desc' }, { prefix: 'asc' }, { branchId: 'asc' }],
    });
  }
}
