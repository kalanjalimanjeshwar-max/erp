import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { apiRouter } from './routes/api.routes.js';
import {
  requireCookieCsrfPreBody,
  requirePublicMutationOrigin,
} from './middleware/auth.middleware.js';
import { errorHandler } from './middleware/error.middleware.js';
import { createSecurityHeadersMiddleware } from './middleware/security-headers.middleware.js';
import { RestoreReconcilerService } from './services/restore-reconciler.service.js';

import {
  isHttpsRequest,
  normalizeHttpOrigin as normalizeCorsOrigin,
  parseAllowedOrigins,
  resolveExpressTrustProxy,
} from './security/origin.policy.js';

export { normalizeCorsOrigin, parseAllowedOrigins, resolveExpressTrustProxy };

export interface CreateAppOptions {
  /**
   * Optional explicit override for allowed CORS origins (primarily for testing).
   * When omitted, origins are read from `process.env.ALLOWED_ORIGINS` (comma-separated).
   */
  allowedOrigins?: string | readonly string[];
  /**
   * Optional explicit override for trusted reverse-proxy hop count (`0..5`).
   * When omitted, read from `process.env.TRUST_PROXY_HOPS` (defaults to `1`, invalid fails closed to `false`).
   */
  trustProxyHops?: number | string;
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
      exposedHeaders: ['Content-Disposition', 'X-Backup-SHA256'],
    })(req, res, next);
  };
}

export function createApp(options?: CreateAppOptions): Express {
  const app = express();

  // Do not advertise Express version
  app.disable('x-powered-by');

  // Respect validated TRUST_PROXY_HOPS (0 -> false, 1..5 -> hop count, unset -> 1, invalid -> false)
  app.set('trust proxy', resolveExpressTrustProxy(options?.trustProxyHops));

  // Express 4's built-in req.protocol reads the leftmost X-Forwarded-Proto token even with numeric
  // trust proxy hops. Align req.protocol (and therefore req.secure) with isHttpsRequest() boundary
  // evaluation so leftmost spoofing cannot diverge from CSRF or HSTS checks.
  Object.defineProperty(app.request, 'protocol', {
    configurable: true,
    enumerable: true,
    get(this: Request) {
      return isHttpsRequest(this, { ignoreCookieSecureOverride: true }) ? 'https' : 'http';
    },
  });

  // Global security headers (nosniff, Referrer-Policy, Permissions-Policy, prod X-Frame-Options,
  // conditional HTTPS HSTS, and CSP Report-Only by default / opt-in enforce via CSP_MODE=enforce)
  app.use(createSecurityHeadersMiddleware());

  // Strict explicit CORS origin allowlist (H-01: never reflect arbitrary origins with credentials)
  const allowedOrigins = parseAllowedOrigins(
    options?.allowedOrigins !== undefined ? options.allowedOrigins : process.env.ALLOWED_ORIGINS
  );
  app.locals.allowedOrigins = allowedOrigins;
  app.use(createStrictCorsMiddleware(allowedOrigins));
  app.use(cookieParser());
  // Never store API responses (including 401/403/500 errors) in browser or proxy caches unless a controller explicitly overrides Cache-Control
  app.use('/api', (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    next();
  });
  // Enforce fail-closed cookie CSRF validation before any JSON/raw body parser buffers payloads
  app.use('/api', requireCookieCsrfPreBody);
  // Enforce public login/setup origin & Fetch-Metadata checks before JSON/raw body parsers buffer payloads
  app.use(
    [
      '/api/setup/bootstrap',
      '/api/setup/branding',
      '/api/setup/recovery',
      '/api/auth/login',
      '/api/auth/preview-login',
    ],
    requirePublicMutationOrigin
  );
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
  app.use('/api/notifications/push', express.json({ limit: '16kb' }));
  app.use(express.json());

  // Fail-closed startup restore reconciliation gate:
  // Only liveness (/api/health) and readiness (/api/ready) diagnostic endpoints are permitted
  // until crash-recovery reconciliation succeeds with zero unresolved/corrupt restore journals.
  app.use('/api', (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === '/health' || req.path === '/ready') {
      next();
      return;
    }
    const status = RestoreReconcilerService.getReadinessStatus();
    if (!status.enforced || status.ready) {
      next();
      return;
    }
    const code =
      status.state === 'BLOCKED'
        ? 'RESTORE_RECONCILIATION_BLOCKED'
        : 'RESTORE_RECONCILIATION_PENDING';
    res.status(503).json({
      error: {
        code,
        message:
          status.state === 'BLOCKED'
            ? 'Application is temporarily unavailable while unresolved or corrupt restore recovery journals require reconciliation.'
            : 'Application is initializing and completing startup restore crash-recovery reconciliation. Please retry shortly.',
      },
    });
  });

  // Mount API endpoints
  app.use('/api', apiRouter);

  // Global Error Handler
  app.use(errorHandler);

  return app;
}
