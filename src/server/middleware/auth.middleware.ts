import { Request, Response, NextFunction } from 'express';
import { AuthService, SESSION_COOKIE_NAME } from '../services/auth.service.js';
import { PermissionService } from '../services/permission.service.js';
import {
  normalizeHttpOrigin,
  normalizeRefererOrigin,
  parseAllowedOrigins,
  resolveTrustedRequestOrigins,
} from '../security/origin.policy.js';
import { AuthUser, AppModule, AppAction, ApiErrorResponse } from '../../shared/types.js';

// Extend Express Request with authenticated user context
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      correlationId?: string;
    }
  }
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const REQUIRED_CSRF_HEADER_NAME = 'x-requested-with';
const REQUIRED_CSRF_HEADER_VALUE = 'CoreERP';
const ALLOWED_SEC_FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site']);

export type CookieCsrfErrorCode =
  | 'CSRF_ORIGIN_MISSING'
  | 'CSRF_ORIGIN_MISMATCH'
  | 'CSRF_HEADER_REQUIRED';

export interface CookieCsrfValidationResult {
  allowed: boolean;
  code?: CookieCsrfErrorCode;
  message?: string;
}

function countRawHeaderOccurrences(req: Request, headerNameLower: string): number {
  if (!Array.isArray(req.rawHeaders)) {
    return -1;
  }

  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === headerNameLower) {
      count += 1;
    }
  }
  return count;
}

function resolveExplicitAllowedOrigins(req: Request): ReadonlySet<string> {
  const configured =
    req.app?.locals?.allowedOrigins instanceof Set
      ? (req.app.locals.allowedOrigins as ReadonlySet<string>)
      : parseAllowedOrigins(process.env.ALLOWED_ORIGINS);

  const normalized = new Set<string>();
  for (const origin of configured) {
    const canonical = normalizeHttpOrigin(origin);
    if (canonical) {
      normalized.add(canonical);
    }
  }
  return normalized;
}

/**
 * Fail-closed CSRF validator for cookie-authenticated state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`):
 * 1. Resolves trusted origins strictly via `resolveTrustedRequestOrigins(req)` (never trusting raw `X-Forwarded-Host`).
 * 2. Validates `Origin` strictly; falls back to `Referer` ONLY when `Origin` is completely absent.
 *    Rejects blank, whitespace, `'null'`, duplicate, malformed, cross-scheme, or unlisted origins.
 *    Fails closed (`CSRF_ORIGIN_MISSING`) when both `Origin` and `Referer` are absent.
 * 3. Enforces `Sec-Fetch-Site` when present (`none`/invalid rejected; `cross-site` allowed only when
 *    the validated `Origin` is explicitly configured in `ALLOWED_ORIGINS`).
 * 4. Enforces Option A defense-in-depth: requires exactly one `X-Requested-With: CoreERP` header
 *    (never as the sole defense; always paired with Origin/Referer + Sec-Fetch-Site validation).
 */
export function validateCookieCsrfRequest(req: Request): CookieCsrfValidationResult {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    return { allowed: true };
  }

  const trustedOrigins = resolveTrustedRequestOrigins(req);
  if (trustedOrigins.size === 0) {
    return {
      allowed: false,
      code: 'CSRF_ORIGIN_MISMATCH',
      message: 'Cross-origin request rejected. Please refresh the page and try again.',
    };
  }

  const rawOrigin = req.headers.origin;
  const originOccurrences = countRawHeaderOccurrences(req, 'origin');
  const hasOriginHeader = rawOrigin !== undefined || originOccurrences > 0;

  let validatedOrigin: string | null = null;
  let validatedVia: 'origin' | 'referer' | null = null;

  if (hasOriginHeader) {
    if (originOccurrences > 1 || typeof rawOrigin !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedOrigin = normalizeHttpOrigin(rawOrigin);
    if (!normalizedOrigin || !trustedOrigins.has(normalizedOrigin)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    validatedOrigin = normalizedOrigin;
    validatedVia = 'origin';
  } else {
    const rawReferer = req.headers.referer;
    const refererOccurrences = countRawHeaderOccurrences(req, 'referer');
    const hasRefererHeader = rawReferer !== undefined || refererOccurrences > 0;

    if (!hasRefererHeader) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISSING',
        message: 'Missing request origin metadata. Please refresh the page and try again.',
      };
    }

    if (refererOccurrences > 1 || typeof rawReferer !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedRefererOrigin = normalizeRefererOrigin(rawReferer);
    if (!normalizedRefererOrigin || !trustedOrigins.has(normalizedRefererOrigin)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    validatedOrigin = normalizedRefererOrigin;
    validatedVia = 'referer';
  }

  const rawSecFetchSite = req.headers['sec-fetch-site'];
  const sfsOccurrences = countRawHeaderOccurrences(req, 'sec-fetch-site');
  if (rawSecFetchSite !== undefined || sfsOccurrences > 0) {
    if (sfsOccurrences > 1 || typeof rawSecFetchSite !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedSfs = rawSecFetchSite.trim().toLowerCase();
    if (!normalizedSfs || !ALLOWED_SEC_FETCH_SITES.has(normalizedSfs)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    if (normalizedSfs === 'cross-site') {
      const explicitAllowedOrigins = resolveExplicitAllowedOrigins(req);
      if (
        validatedVia !== 'origin' ||
        !validatedOrigin ||
        !explicitAllowedOrigins.has(validatedOrigin)
      ) {
        return {
          allowed: false,
          code: 'CSRF_ORIGIN_MISMATCH',
          message: 'Cross-origin request rejected. Please refresh the page and try again.',
        };
      }
    }
  }

  const rawRequestedWith = req.headers[REQUIRED_CSRF_HEADER_NAME];
  const requestedWithOccurrences = countRawHeaderOccurrences(req, REQUIRED_CSRF_HEADER_NAME);
  if (
    requestedWithOccurrences > 1 ||
    typeof rawRequestedWith !== 'string' ||
    rawRequestedWith.trim() !== REQUIRED_CSRF_HEADER_VALUE
  ) {
    return {
      allowed: false,
      code: 'CSRF_HEADER_REQUIRED',
      message: 'Required anti-CSRF request header is missing or invalid. Please refresh the page and try again.',
    };
  }

  return { allowed: true };
}

export function isCookieCsrfRequestAllowed(req: Request): boolean {
  return validateCookieCsrfRequest(req).allowed;
}

function hasSessionCookieToken(req: Request): boolean {
  const rawCookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  return typeof rawCookieToken === 'string' && rawCookieToken.trim().length > 0;
}

/**
 * Pre-body-parser Express middleware mounted on `/api` immediately after `cookieParser()`
 * and strictly BEFORE all JSON/raw body parsers (`express.json`, `express.raw`).
 *
 * Rejects unauthorized cookie-authenticated state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`)
 * before the server buffers or parses multi-megabyte request bodies.
 *
 * - Safe methods (`GET`, `HEAD`, `OPTIONS`) pass through.
 * - Requests without a session cookie (Bearer-only API callers, biometric device endpoints,
 *   and unauthenticated login/setup requests) pass through to downstream route guards.
 * - Requests carrying a session cookie (including dual Cookie + Bearer) enforce full fail-closed
 *   `validateCookieCsrfRequest(req)` (Origin/Referer + Sec-Fetch-Site + Option A `X-Requested-With: CoreERP`).
 */
export function requireCookieCsrfPreBody(
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): void {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  if (!hasSessionCookieToken(req)) {
    next();
    return;
  }

  const csrfResult = validateCookieCsrfRequest(req);
  if (!csrfResult.allowed) {
    res.status(403).json({
      error: {
        code: csrfResult.code ?? 'CSRF_ORIGIN_MISMATCH',
        message:
          csrfResult.message ??
          'Cross-origin request rejected. Please refresh the page and try again.',
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  next();
}

/**
 * Origin & Fetch-Metadata validator for unauthenticated state-changing login and initial-setup
 * endpoints (`/api/auth/login`, `/api/auth/preview-login`, `/api/setup/bootstrap`,
 * `/api/setup/branding/upload`, `/api/setup/branding/assets/:id`).
 *
 * - Rejects invalid, blank, `'null'`, duplicate, malformed, cross-scheme, or unlisted `Origin`
 *   when present (without falling back to `Referer`).
 * - When `Origin` is absent, validates `Referer` strictly against `resolveTrustedRequestOrigins(req)`.
 * - Enforces `Sec-Fetch-Site` when present (`none`/invalid/duplicate rejected; `cross-site` allowed
 *   ONLY when `Origin` is present and explicitly configured in `ALLOWED_ORIGINS`).
 * - Preserves explicitly approved headless-client behavior ONLY when `Origin`, `Referer`, and
 *   `Sec-Fetch-Site` are ALL absent.
 */
export function validatePublicMutationOrigin(req: Request): CookieCsrfValidationResult {
  if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
    return { allowed: true };
  }

  const rawOrigin = req.headers.origin;
  const originOccurrences = countRawHeaderOccurrences(req, 'origin');
  const hasOriginHeader = rawOrigin !== undefined || originOccurrences > 0;

  const rawReferer = req.headers.referer;
  const refererOccurrences = countRawHeaderOccurrences(req, 'referer');
  const hasRefererHeader = rawReferer !== undefined || refererOccurrences > 0;

  const rawSecFetchSite = req.headers['sec-fetch-site'];
  const sfsOccurrences = countRawHeaderOccurrences(req, 'sec-fetch-site');
  const hasSecFetchSiteHeader = rawSecFetchSite !== undefined || sfsOccurrences > 0;

  // Approved headless-client exception: permitted ONLY when all three browser origin metadata headers are absent.
  if (!hasOriginHeader && !hasRefererHeader && !hasSecFetchSiteHeader) {
    return { allowed: true };
  }

  const trustedOrigins = resolveTrustedRequestOrigins(req);
  if (trustedOrigins.size === 0) {
    return {
      allowed: false,
      code: 'CSRF_ORIGIN_MISMATCH',
      message: 'Cross-origin request rejected. Please refresh the page and try again.',
    };
  }

  let validatedOrigin: string | null = null;
  let validatedVia: 'origin' | 'referer' | null = null;

  if (hasOriginHeader) {
    if (originOccurrences > 1 || typeof rawOrigin !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedOrigin = normalizeHttpOrigin(rawOrigin);
    if (!normalizedOrigin || !trustedOrigins.has(normalizedOrigin)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    validatedOrigin = normalizedOrigin;
    validatedVia = 'origin';
  } else if (hasRefererHeader) {
    if (refererOccurrences > 1 || typeof rawReferer !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedRefererOrigin = normalizeRefererOrigin(rawReferer);
    if (!normalizedRefererOrigin || !trustedOrigins.has(normalizedRefererOrigin)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    validatedOrigin = normalizedRefererOrigin;
    validatedVia = 'referer';
  }

  if (hasSecFetchSiteHeader) {
    if (sfsOccurrences > 1 || typeof rawSecFetchSite !== 'string') {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    const normalizedSfs = rawSecFetchSite.trim().toLowerCase();
    if (!normalizedSfs || !ALLOWED_SEC_FETCH_SITES.has(normalizedSfs)) {
      return {
        allowed: false,
        code: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-origin request rejected. Please refresh the page and try again.',
      };
    }

    if (normalizedSfs === 'cross-site') {
      const explicitAllowedOrigins = resolveExplicitAllowedOrigins(req);
      if (
        validatedVia !== 'origin' ||
        !validatedOrigin ||
        !explicitAllowedOrigins.has(validatedOrigin)
      ) {
        return {
          allowed: false,
          code: 'CSRF_ORIGIN_MISMATCH',
          message: 'Cross-origin request rejected. Please refresh the page and try again.',
        };
      }
    }
  }

  return { allowed: true };
}

/**
 * Route-level middleware protecting unauthenticated state-changing login and setup endpoints
 * against cross-site login/setup CSRF.
 */
export function requirePublicMutationOrigin(
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): void {
  const result = validatePublicMutationOrigin(req);
  if (!result.allowed) {
    res.status(403).json({
      error: {
        code: result.code ?? 'CSRF_ORIGIN_MISMATCH',
        message:
          result.message ??
          'Cross-origin request rejected. Please refresh the page and try again.',
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  next();
}

/**
 * Extracts and verifies session token from HTTP-only cookie or Bearer authorization header
 */
export async function requireAuth(
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): Promise<void> {
  const timestamp = new Date().toISOString();

  // Extract correlation ID or assign one
  req.correlationId = (req.headers['x-correlation-id'] as string) || `req-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;

  // 1. Check HttpOnly cookie first, then fallback to Authorization header
  const rawCookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  const cookieToken: string | undefined =
    typeof rawCookieToken === 'string' && rawCookieToken.trim().length > 0
      ? rawCookieToken.trim()
      : undefined;
  let rawToken: string | undefined = cookieToken;
  let authenticatedViaCookie = Boolean(cookieToken);

  if (!rawToken && req.headers.authorization?.startsWith('Bearer ')) {
    rawToken = req.headers.authorization.substring(7).trim();
    authenticatedViaCookie = false;
  }

  if (!rawToken) {
    res.status(401).json({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication session required to access this endpoint.',
        timestamp,
      },
    });
    return;
  }

  if (authenticatedViaCookie) {
    const csrfResult = validateCookieCsrfRequest(req);
    if (!csrfResult.allowed) {
      res.status(403).json({
        error: {
          code: csrfResult.code ?? 'CSRF_ORIGIN_MISMATCH',
          message:
            csrfResult.message ??
            'Cross-origin request rejected. Please refresh the page and try again.',
          timestamp,
        },
      });
      return;
    }
  }

  const sessionPayload = AuthService.verifySessionToken(rawToken);

  if (!sessionPayload) {
    res.status(401).json({
      error: {
        code: 'SESSION_EXPIRED',
        message: 'Session has expired or is invalid. Please sign in again.',
        timestamp,
      },
    });
    return;
  }

  // Validate active account, tenant binding, and tokenVersion
  let freshUser: AuthUser | null = null;
  try {
    freshUser = await AuthService.validateSessionUser(sessionPayload);
  } catch (err) {
    next(err);
    return;
  }

  if (!freshUser) {
    res.status(401).json({
      error: {
        code: 'ACCOUNT_INACTIVE_OR_REVOKED',
        message: 'Account is inactive or session has been revoked.',
        timestamp,
      },
    });
    return;
  }

  req.user = freshUser;
  next();
}

/**
 * Server-side authorization check enforcing the explicit permission matrix
 */
export function requirePermission(module: AppModule, action: AppAction) {
  return async (req: Request, res: Response<ApiErrorResponse>, next: NextFunction): Promise<void> => {
    const timestamp = new Date().toISOString();

    if (!req.user) {
      res.status(401).json({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Authentication required.',
          timestamp,
        },
      });
      return;
    }

    const isGranted = await PermissionService.hasPermission(
      req.user.companyId,
      req.user.role,
      module,
      action
    );

    if (!isGranted) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN_PERMISSION_DENIED',
          message: `Access denied. Role "${req.user.role}" does not have permission "${action}" on module "${module}".`,
          timestamp,
        },
      });
      return;
    }

    next();
  };
}

/**
 * Server-side authorization check allowing access when the user holds ANY of the
 * specified existing module/action permissions via PermissionService.hasPermission.
 * Fails closed on infrastructure errors via PermissionService.
 */
export function requireAnyPermission(
  permissions: Array<{ module: AppModule; action: AppAction }>
) {
  return async (req: Request, res: Response<ApiErrorResponse>, next: NextFunction): Promise<void> => {
    const timestamp = new Date().toISOString();

    if (!req.user) {
      res.status(401).json({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Authentication required.',
          timestamp,
        },
      });
      return;
    }

    for (const perm of permissions) {
      const isGranted = await PermissionService.hasPermission(
        req.user.companyId,
        req.user.role,
        perm.module,
        perm.action
      );
      if (isGranted) {
        next();
        return;
      }
    }

    const requiredLabel = permissions.map((p) => `${p.module}:${p.action}`).join(' or ');
    res.status(403).json({
      error: {
        code: 'FORBIDDEN_PERMISSION_DENIED',
        message: `Access denied. Role "${req.user.role}" requires one of the following permissions: ${requiredLabel}.`,
        timestamp,
      },
    });
  };
}

/**
 * Enforces company boundary isolation
 * Guarantees that any companyId route parameter matches the authenticated user's company scope
 */
export function enforceCompanyScope(
  req: Request,
  res: Response<ApiErrorResponse>,
  next: NextFunction
): void {
  const timestamp = new Date().toISOString();
  const routeCompanyId = req.params.companyId;

  if (routeCompanyId && req.user && routeCompanyId !== req.user.companyId) {
    res.status(403).json({
      error: {
        code: 'CROSS_COMPANY_ACCESS_FORBIDDEN',
        message: 'Access denied. You cannot access or modify resources from another company.',
        timestamp,
      },
    });
    return;
  }

  next();
}
