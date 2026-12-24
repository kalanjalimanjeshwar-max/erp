import type { Request } from 'express';

const STRICT_INCOMING_ORIGIN_AUTHORITY_REGEX = /^https?:\/\/[^/?#\s@]+$/i;
const STRICT_HOST_HEADER_FORBIDDEN_CHARS_REGEX = /[\s@/?#,*]/;
const PLACEHOLDER_APP_URLS = new Set(['my_app_url', 'your_app_url']);
const MAX_TRUSTED_PROXY_HOPS = 5;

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
 * Parses and normalizes a single HTTP(S) origin string into its canonical `scheme://host[:port]` form.
 * Rejects wildcards, non-http(s) schemes, credentials, paths, query strings, fragments, and `null`.
 *
 * Preserves exact H-01 CORS validation semantics.
 */
export function normalizeHttpOrigin(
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

/**
 * Extracts the canonical `scheme://host[:port]` origin from an HTTP `Referer` URL.
 * Rejects non-http(s) schemes, embedded credentials, embedded whitespace, wildcards, and `null` origins.
 */
export function normalizeRefererOrigin(rawReferer: string): string | null {
  if (typeof rawReferer !== 'string') return null;

  const trimmed = rawReferer.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || /\s/.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '') {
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

    const normalized = normalizeHttpOrigin(trimmed, { allowTrailingSlash: true });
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

/**
 * Parses configured `APP_URL` into a canonical exact origin (`scheme://host[:port]`).
 * Safely ignores unset values, template placeholders (e.g. `MY_APP_URL`), wildcards,
 * credentials, query strings, fragments, and malformed URLs.
 */
export function parseConfiguredAppOrigin(rawAppUrl?: string): string | null {
  if (typeof rawAppUrl !== 'string') return null;

  const trimmed = rawAppUrl.trim();
  if (
    !trimmed ||
    PLACEHOLDER_APP_URLS.has(trimmed.toLowerCase()) ||
    trimmed.includes('*') ||
    /\s/.test(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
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

function parseOptionalHopsOverride(rawHops?: number | string): number | null {
  if (rawHops === undefined || rawHops === null || rawHops === '') {
    return null;
  }

  const numeric =
    typeof rawHops === 'number'
      ? rawHops
      : typeof rawHops === 'string' && /^\d+$/.test(rawHops.trim())
        ? Number.parseInt(rawHops.trim(), 10)
        : Number.NaN;

  if (!Number.isInteger(numeric) || numeric < 0 || numeric > MAX_TRUSTED_PROXY_HOPS) {
    return null;
  }

  return numeric;
}

/**
 * Resolves the Express `trust proxy` setting from `TRUST_PROXY_HOPS` (or an explicit override).
 * - Unset/empty: defaults to `1` (single reverse proxy; preserves existing deployment behavior).
 * - `0`: returns `false` (direct exposure; Express ignores all `X-Forwarded-*` headers).
 * - `1..5`: returns that exact hop count so `req.ip`, `req.protocol`, rate limiters, cookies,
 *   CSRF origin checks, and HSTS share identical proxy-hop assumptions.
 * - Invalid value: fails closed to `false` (never trust arbitrary forwarded headers).
 */
export function resolveExpressTrustProxy(rawHops?: number | string): number | false {
  const candidate = rawHops !== undefined ? rawHops : process.env.TRUST_PROXY_HOPS;
  if (candidate === undefined || candidate === null || candidate === '') {
    return 1;
  }
  const parsed = parseOptionalHopsOverride(candidate);
  if (parsed === null || parsed === 0) {
    return false;
  }
  return parsed;
}

/**
 * Resolves the effective trusted proxy hop count for forwarded header evaluation.
 * - If Express `trust proxy` is explicitly disabled (`false` or `0`), always returns `0`.
 * - Otherwise honors a validated `TRUST_PROXY_HOPS` integer override (`0..5`) when provided.
 * - Otherwise uses the numeric Express `trust proxy` setting, or `1` when truthy.
 */
export function getTrustedProxyHops(
  req: Pick<Request, 'app'>,
  options?: { trustProxyHops?: number | string }
): number {
  const trustProxy =
    req.app && typeof req.app.get === 'function' ? req.app.get('trust proxy') : undefined;

  if (trustProxy === false || trustProxy === 0 || trustProxy === undefined || trustProxy === null) {
    return 0;
  }

  const override = parseOptionalHopsOverride(
    options?.trustProxyHops !== undefined ? options.trustProxyHops : process.env.TRUST_PROXY_HOPS
  );
  if (override !== null) {
    return override;
  }

  if (typeof trustProxy === 'number') {
    if (!Number.isInteger(trustProxy) || trustProxy <= 0) {
      return 0;
    }
    return Math.min(trustProxy, MAX_TRUSTED_PROXY_HOPS);
  }

  return 1;
}

export interface HttpsDetectionOptions {
  /** Optional explicit override (`"true"` or `"false"`), defaulting to `process.env.COOKIE_SECURE`. */
  cookieSecure?: string;
  /** Optional explicit trusted proxy hop count (`0..5`), defaulting to `process.env.TRUST_PROXY_HOPS`. */
  trustProxyHops?: number | string;
  /**
   * When true, ignores `COOKIE_SECURE` env/option override and relies solely on direct TLS
   * sockets or trusted `X-Forwarded-Proto` headers (used for HSTS so plain HTTP never pins HSTS).
   */
  ignoreCookieSecureOverride?: boolean;
}

/**
 * Deployment-safe HTTPS detection:
 * 1. Direct TLS socket (`req.socket.encrypted === true`) -> always `true`.
 * 2. Explicit operator override (`COOKIE_SECURE=true|false`) -> deterministic regardless of proxy headers
 *    (unless `ignoreCookieSecureOverride: true` is set, e.g., for HSTS emission).
 * 3. If Express `trust proxy` is disabled -> ignores `X-Forwarded-Proto` (`false`).
 * 4. If `trust proxy` is enabled with `H` hops -> validates all comma-separated `X-Forwarded-Proto`
 *    tokens strictly (`http` | `https` only) and inspects the trusted hop boundary `tokens[tokens.length - H]`
 *    (preventing leftmost client spoofing while supporting multi-hop CDN -> proxy chains when `H` is configured).
 */
export function isHttpsRequest(
  req: Pick<Request, 'app' | 'headers' | 'socket'>,
  options?: HttpsDetectionOptions
): boolean {
  const socket = req.socket as { encrypted?: boolean } | undefined;
  if (socket?.encrypted === true) {
    return true;
  }

  if (!options?.ignoreCookieSecureOverride) {
    const rawCookieSecure =
      options?.cookieSecure !== undefined ? options.cookieSecure : process.env.COOKIE_SECURE;
    if (typeof rawCookieSecure === 'string') {
      const normalized = rawCookieSecure.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
  }

  const hops = getTrustedProxyHops(req, { trustProxyHops: options?.trustProxyHops });
  if (hops <= 0) {
    return false;
  }

  const rawForwardedProto = req.headers['x-forwarded-proto'];
  if (rawForwardedProto === undefined) {
    return false;
  }

  const joined = Array.isArray(rawForwardedProto)
    ? rawForwardedProto.join(',')
    : typeof rawForwardedProto === 'string'
      ? rawForwardedProto
      : '';

  if (joined.trim().length === 0) {
    return false;
  }

  const tokens = joined.split(',').map((token) => token.trim().toLowerCase());
  if (tokens.length === 0 || tokens.some((token) => token !== 'http' && token !== 'https')) {
    return false;
  }

  if (tokens.length === 1) {
    return tokens[0] === 'https';
  }

  const trustedIndex = Math.max(0, tokens.length - hops);
  return tokens[trustedIndex] === 'https';
}

export interface ResolveTrustedOriginsOptions extends HttpsDetectionOptions {
  /** Explicit allowlist of canonical origins (defaults to `req.app.locals.allowedOrigins`, then `process.env.ALLOWED_ORIGINS`). */
  allowedOrigins?: ReadonlySet<string>;
  /** Explicit canonical app URL override (defaults to `process.env.APP_URL`). */
  appUrl?: string;
}

/**
 * Resolves the exact set of canonical trusted origins (`scheme://host[:normalizedPort]`) for a request.
 *
 * Security invariant (HIGH-2): NEVER reads or trusts raw `X-Forwarded-Host`.
 * Trusted origins are built exclusively from:
 * 1. Explicit `ALLOWED_ORIGINS` (shared with H-01 CORS allowlist)
 * 2. Validated canonical `APP_URL`
 * 3. Canonical same-origin derived from validated `req.headers.host` + `isHttpsRequest(req)`
 */
export function resolveTrustedRequestOrigins(
  req: Pick<Request, 'app' | 'headers' | 'socket'>,
  options?: ResolveTrustedOriginsOptions
): ReadonlySet<string> {
  const trusted = new Set<string>();

  const configuredAllowed =
    options?.allowedOrigins ??
    (req.app?.locals?.allowedOrigins instanceof Set
      ? (req.app.locals.allowedOrigins as ReadonlySet<string>)
      : parseAllowedOrigins(process.env.ALLOWED_ORIGINS));

  for (const origin of configuredAllowed) {
    const normalized = normalizeHttpOrigin(origin);
    if (normalized) {
      trusted.add(normalized);
    }
  }

  const appOrigin = parseConfiguredAppOrigin(
    options?.appUrl !== undefined ? options.appUrl : process.env.APP_URL
  );
  if (appOrigin) {
    trusted.add(appOrigin);
  }

  const rawHost = req.headers.host;
  if (
    typeof rawHost === 'string' &&
    rawHost.length > 0 &&
    !STRICT_HOST_HEADER_FORBIDDEN_CHARS_REGEX.test(rawHost)
  ) {
    const scheme = isHttpsRequest(req, options) ? 'https:' : 'http:';
    const hostOrigin = normalizeHttpOrigin(`${scheme}//${rawHost}`);
    if (hostOrigin) {
      trusted.add(hostOrigin);
    }
  }

  return trusted;
}
