import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { ApiErrorResponse } from '../../shared/types.js';
import {
  extractDbErrorCode,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
} from '../db/tx-safety.js';

const PRISMA_ERROR_CODE_REGEX = /^P\d{4}$/i;
const PG_SQLSTATE_REGEX = /^(?:0[0-9A-Z]|2[0-9A-Z]|3[0-9A-Z]|4[0-9A-Z]|5[0-9A-Z]|XX)[0-9A-Z]{3}$/;
const RAW_DB_OR_SQL_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /Invalid `prisma\.[^`]+` invocation/i,
  /\bPrismaClient[A-Za-z]*Error\b/,
  /\bRaw query failed\b/i,
  /\bForeign key constraint failed\b/i,
  /\bviolates\s+(?:foreign\s+key|not-null|check|exclusion)\s+constraint\b/i,
  /\bcurrent\s+transaction\s+is\s+aborted\b/i,
  /\brelation\s+"[^"]+"\s+does\s+not\s+exist\b/i,
  /\bcolumn\s+"[^"]+"\s+(?:of\s+relation\s+"[^"]+"\s+)?does\s+not\s+exist\b/i,
  /\bsyntax\s+error\s+at\s+or\s+near\b/i,
  /\bConnectorError\b/i,
  /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+"[^"]+"\s+SET|DELETE\s+FROM)\b/i,
];

function redactDbCredentials(input: string): string {
  return input.replace(/(postgresql|postgres):\/\/[^@\s]+@/gi, '$1://***:***@');
}

function isPrismaErrorName(name: string): boolean {
  return /^PrismaClient/i.test(name);
}

function isPrismaErrorCode(code: string): boolean {
  return PRISMA_ERROR_CODE_REGEX.test(code);
}

function isPgSqlState(code: string): boolean {
  return PG_SQLSTATE_REGEX.test(code);
}

function isUnrecognizedDatabaseOrPrismaError(
  err: unknown,
  errName: string,
  rawCode: string,
  dbErrorCode: string,
  message: string
): boolean {
  if (isPrismaErrorName(errName)) return true;
  if (isPrismaErrorCode(rawCode) || isPrismaErrorCode(dbErrorCode)) return true;
  if (isPgSqlState(rawCode) || isPgSqlState(dbErrorCode)) return true;
  if (
    err &&
    typeof err === 'object' &&
    'clientVersion' in err &&
    typeof (err as { clientVersion?: unknown }).clientVersion === 'string'
  ) {
    return true;
  }
  return RAW_DB_OR_SQL_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response<ApiErrorResponse>,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _next: NextFunction
): void {
  const timestamp = new Date().toISOString();

  // 1. Zod Validation Errors
  if (err instanceof ZodError) {
    const formattedIssues = err.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
    }));

    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request data provided',
        details: formattedIssues,
        timestamp,
      },
    });
    return;
  }

  // 2. Custom status code errors
  const customErr = (err && typeof err === 'object' ? err : {}) as {
    name?: string;
    statusCode?: number;
    status?: number;
    message?: string;
    code?: string;
  };
  const errName = typeof customErr.name === 'string' ? customErr.name.trim() : '';
  const rawCode = typeof customErr.code === 'string' ? customErr.code.trim() : '';
  const explicitStatus = customErr.statusCode ?? customErr.status;
  const statusCode =
    typeof explicitStatus === 'number' && Number.isInteger(explicitStatus) ? explicitStatus : 500;
  const message =
    typeof customErr.message === 'string' && customErr.message
      ? customErr.message
      : 'An unexpected internal error occurred';

  // 3. PostgreSQL / Prisma specific safe error parsing
  const dbErrorCode = extractDbErrorCode(err);
  if (dbErrorCode === 'P2023' || dbErrorCode === '22P02') {
    res.status(400).json({
      error: {
        code: 'INVALID_IDENTIFIER',
        message: 'Invalid UUID or identifier format provided.',
        timestamp,
      },
    });
    return;
  }

  if (isPgUniqueViolation(err)) {
    res.status(409).json({
      error: {
        code: 'UNIQUE_CONSTRAINT_VIOLATION',
        message: 'A record with this identifier or unique attribute already exists',
        timestamp,
      },
    });
    return;
  }

  if (isRetryablePgTransactionError(err)) {
    res.status(409).json({
      error: {
        code: 'CONCURRENT_TRANSACTION_CONFLICT',
        message: 'A concurrent update conflicted with this operation. Please refresh and try again.',
        timestamp,
      },
    });
    return;
  }

  if (rawCode === 'P1001' || dbErrorCode === 'P1001' || message.includes('connect ECONNREFUSED')) {
    res.status(503).json({
      error: {
        code: 'DATABASE_UNREACHABLE',
        message: 'PostgreSQL database service is currently unavailable. Please verify container or connection state.',
        timestamp,
      },
    });
    return;
  }

  // Never leak internal encryption/decryption errors, key IDs, or envelope details
  if (errName === 'PushSubscriptionCryptoError' || rawCode.startsWith('PUSH_CRYPTO_')) {
    console.error('[PushCryptoMiddlewareSanitizer]', {
      statusCode: 503,
      code: 'PUSH_SUBSCRIPTION_CRYPTO_ERROR',
      timestamp,
    });
    res.status(503).json({
      error: {
        code: 'PUSH_SUBSCRIPTION_CRYPTO_ERROR',
        message:
          'Push subscription encryption service is temporarily unavailable. Please contact an administrator.',
        timestamp,
      },
    });
    return;
  }

  if (
    /\[CRYPTO_(ERROR|AUTH_FAILED)\]/i.test(message) ||
    /Unsupported state or unable to authenticate data/i.test(message) ||
    /Unknown encryption key ID/i.test(message) ||
    /ciphertext envelope/i.test(message)
  ) {
    console.error('[CryptoMiddlewareSanitizer]', {
      statusCode: 503,
      code: 'BANK_DETAILS_CRYPTO_ERROR',
      timestamp,
    });
    res.status(503).json({
      error: {
        code: 'BANK_DETAILS_CRYPTO_ERROR',
        message:
          'Sensitive data could not be processed due to an encryption configuration or integrity error. Please contact a Super Admin.',
        timestamp,
      },
    });
    return;
  }

  // 4. Sanitize all unrecognized Prisma / PostgreSQL / SQL errors so raw DB codes,
  //    table/column/constraint names, and query details are never returned to clients.
  //    Preserve intentional explicitly mapped application 4xx responses.
  const isExplicitApp4xx =
    typeof explicitStatus === 'number' &&
    Number.isInteger(explicitStatus) &&
    explicitStatus >= 400 &&
    explicitStatus < 500 &&
    !isPrismaErrorName(errName) &&
    !isPrismaErrorCode(rawCode) &&
    !isPrismaErrorCode(dbErrorCode) &&
    !isPgSqlState(rawCode) &&
    !isPgSqlState(dbErrorCode);

  if (
    !isExplicitApp4xx &&
    isUnrecognizedDatabaseOrPrismaError(err, errName, rawCode, dbErrorCode, message)
  ) {
    console.error('[DatabaseErrorSanitizer]', {
      errorName: errName || 'Error',
      prismaCode: isPrismaErrorCode(rawCode) ? rawCode : undefined,
      dbErrorCode: dbErrorCode || undefined,
      statusCode: 500,
      timestamp,
      message: redactDbCredentials(message),
    });
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected database error occurred. Please try again later.',
        timestamp,
      },
    });
    return;
  }

  // Never leak credentials or stack traces
  const safeMessage = redactDbCredentials(message);
  const safeCode =
    statusCode >= 500 && (isPrismaErrorCode(rawCode) || isPgSqlState(rawCode))
      ? 'INTERNAL_ERROR'
      : rawCode || (statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');

  res.status(statusCode).json({
    error: {
      code: safeCode,
      message: safeMessage,
      timestamp,
    },
  });
}
