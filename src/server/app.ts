import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { apiRouter } from './routes/api.routes.js';
import { errorHandler } from './middleware/error.middleware.js';

export interface CreateAppOptions {
  /**
   * Optional explicit override for allowed CORS origins (primarily for testing).
   * When omitted, origins are read from `process.env.ALLOWED_ORIGINS` (comma-separated).
   */
  allowedOrigins?: string | readonly string[];
}

const STRICT_INCOMING_ORIGIN_AUTHORITY_REGEX = /^https?:\/\/[^/?#\s@]+$/i;

/**
 * Parses and normalizes a single origin string into its canonical `scheme://host[:port]` form.
 * Rejects wildcards, non-http(s) schemes, credentials, paths, query strings, fragments, and `null`.
 */
export function normalizeCorsOrigin(
  rawOrigin: string,
  options?: { allowTrailingSlash?: boolean }
): string | null {
  if (typeof rawOrigin !== 'string') return null;

  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.includes('*')) {
    return null;
  }

  if (options?.allowTrailingSlash) {
    // Allow at most a single trailing slash in operator configuration, never a path/query/hash
    const withoutSingleTrailingSlash =
      trimmed.endsWith('/') && !trimmed.endsWith('//') ? trimmed.slice(0, -1) : trimmed;
    if (!STRICT_INCOMING_ORIGIN_AUTHORITY_REGEX.test(withoutSingleTrailingSlash)) {
      return null;
    }
    return parseValidatedHttpOrigin(withoutSingleTrailingSlash);
  }

  // Incoming HTTP Origin headers must match exact scheme://authority with no surrounding whitespace
  if (rawOrigin !== trimmed || !STRICT_INCOMING_ORIGIN_AUTHORITY_REGEX.test(trimmed)) {
    return null;
  }

  return parseValidatedHttpOrigin(trimmed);
}

function parseValidatedHttpOrigin(candidate: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }

  if (!parsed.hostname || parsed.origin === 'null') {
    return null;
  }

  return parsed.origin;
}

/**
 * Parses configured `ALLOWED_ORIGINS` (comma-separated string or string array) into a
 * deduplicated Set of canonical exact origins (`scheme://host[:port]`).
 * Invalid entries, wildcards, and empty values are strictly ignored (fail-closed).
 */
export function parseAllowedOrigins(rawValue?: string | readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>();
  if (rawValue === undefined || rawValue === null) {
    return allowed;
  }

  const rawEntries = Array.isArray(rawValue)
    ? rawValue
    : typeof rawValue === 'string'
      ? rawValue.split(',')
      : [];

  for (const entry of rawEntries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const normalized = normalizeCorsOrigin(trimmed, { allowTrailingSlash: true });
    if (normalized) {
      allowed.add(normalized);
    } else if (process.env.NODE_ENV !== 'test') {
      console.warn(
        `[CoreERP Security] Ignoring invalid ALLOWED_ORIGINS entry "${trimmed}". Expected exact origin (e.g. https://erp.example.com).`
      );
    }
  }

  return allowed;
}

function createStrictCorsMiddleware(allowedOrigins: ReadonlySet<string>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Always vary on Origin so caches never mix responses across origins
    res.vary('Origin');

    const rawOriginHeader = req.headers.origin;
    if (typeof rawOriginHeader !== 'string' || rawOriginHeader.length === 0) {
      // No Origin header (same-origin navigation, curl, server-to-server, test clients):
      // proceed normally without emitting Access-Control-Allow-Origin or credentials headers.
      next();
      return;
    }

    const normalizedOrigin = normalizeCorsOrigin(rawOriginHeader);
    if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
      // Unlisted or malformed Origin: never reflect Origin and never emit credentials headers.
      // Reject browser CORS preflight OPTIONS explicitly; let non-preflight requests continue
      // without CORS allow headers (preserving same-origin POSTs and downstream CSRF checks).
      if (req.method.toUpperCase() === 'OPTIONS') {
        res.status(403).json({
          error: {
            code: 'CORS_ORIGIN_FORBIDDEN',
            message: 'Cross-origin request denied by CORS policy.',
          },
        });
        return;
      }
      next();
      return;
    }

    // Explicitly allowlisted exact origin: emit exact canonical origin + credentials
    cors({
      origin: normalizedOrigin,
      credentials: true,
    })(req, res, next);
  };
}

export function createApp(options?: CreateAppOptions): Express {
  const app = express();

  // Respect X-Forwarded-Proto and X-Forwarded-For behind HTTPS reverse proxies
  app.set('trust proxy', 1);

  // Strict explicit CORS origin allowlist (H-01: never reflect arbitrary origins with credentials)
  const allowedOrigins = parseAllowedOrigins(
    options?.allowedOrigins !== undefined ? options.allowedOrigins : process.env.ALLOWED_ORIGINS
  );
  app.use(createStrictCorsMiddleware(allowedOrigins));
  app.use(cookieParser());
  app.use('/api/expenses/attachments', express.json({ limit: '15mb' }));
  app.use(
    ['/api/company/branding', '/api/setup/branding', '/api/documents/export'],
    express.json({ limit: '5mb' })
  );
  app.use(
    ['/api/company/branding', '/api/setup/branding'],
    express.raw({
      type: ['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'],
      limit: '2.2mb',
    })
  );
  app.use(express.json());

  // Mount API endpoints
  app.use('/api', apiRouter);

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
