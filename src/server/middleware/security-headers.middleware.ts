import type { NextFunction, Request, Response } from 'express';
import { isHttpsRequest } from '../security/origin.policy.js';

export type CspMode = 'report-only' | 'enforce' | 'disabled';

export interface SecurityHeadersOptions {
  /** Overrides `process.env.CSP_MODE` (`report-only` | `enforce` | `disabled`). Defaults to `report-only`. */
  cspMode?: CspMode;
  /** Overrides `process.env.NODE_ENV === 'production'` check for `X-Frame-Options`. */
  isProduction?: boolean;
  /** Optional extra frame-ancestors allowed in CSP (e.g., trusted embedded preview host). */
  frameAncestors?: string[];
}

function resolveCspMode(explicit?: CspMode): CspMode {
  if (explicit) return explicit;
  const raw = (process.env.CSP_MODE || 'report-only').trim().toLowerCase();
  if (raw === 'enforce') return 'enforce';
  if (raw === 'disabled' || raw === 'off') return 'disabled';
  return 'report-only';
}

/**
 * Builds a conservative CSP baseline compatible with:
 * - React 19 + Vite production SPA bundles
 * - Tailwind CSS runtime inline styles
 * - Inline `data:` / `blob:` previews for branding logos, seals, signatures, QR codes, and PDF/DOCX exports
 * - Same-origin API calls and downloads
 */
export function buildContentSecurityPolicy(options?: {
  isProduction?: boolean;
  frameAncestors?: string[];
}): string {
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const ancestors =
    options?.frameAncestors && options.frameAncestors.length > 0
      ? options.frameAncestors.join(' ')
      : isProd
        ? "'self'"
        : "'self' https:";

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "form-action 'self'",
    `frame-ancestors ${ancestors}`,
  ].join('; ');
}

/**
 * Global security headers middleware for CoreERP.
 *
 * Safeguards:
 * - `X-Content-Type-Options: nosniff` on every response (including SPA assets and API errors)
 * - `Referrer-Policy: strict-origin-when-cross-origin`
 * - `Permissions-Policy` disabling unused sensitive browser capabilities
 * - `Strict-Transport-Security` ONLY on verified HTTPS requests (never breaks plain HTTP dev)
 * - `X-Frame-Options: SAMEORIGIN` in production (preserves non-production preview iframes)
 * - `Content-Security-Policy-Report-Only` by default (`CSP_MODE=enforce` promotes to enforcing)
 */
export function createSecurityHeadersMiddleware(options?: SecurityHeadersOptions) {
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const cspMode = resolveCspMode(options?.cspMode);
  const cspPolicy = buildContentSecurityPolicy({
    isProduction: isProd,
    frameAncestors: options?.frameAncestors,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!res.getHeader('X-Content-Type-Options')) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
    if (!res.getHeader('Referrer-Policy')) {
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    if (!res.getHeader('Permissions-Policy')) {
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    }
    if (isProd && !res.getHeader('X-Frame-Options')) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    }
    if (
      isHttpsRequest(req, { ignoreCookieSecureOverride: true }) &&
      !res.getHeader('Strict-Transport-Security')
    ) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    if (cspMode === 'enforce' && !res.getHeader('Content-Security-Policy')) {
      res.setHeader('Content-Security-Policy', cspPolicy);
    } else if (
      cspMode === 'report-only' &&
      !res.getHeader('Content-Security-Policy-Report-Only') &&
      !res.getHeader('Content-Security-Policy')
    ) {
      res.setHeader('Content-Security-Policy-Report-Only', cspPolicy);
    }
    next();
  };
}
