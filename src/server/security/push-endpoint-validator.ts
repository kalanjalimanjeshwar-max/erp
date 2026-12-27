/**
 * CoreERP Phase 2B — Web Push Endpoint URL, DNS, IP & Key Material Validator
 *
 * Fail-closed validation for browser PushSubscription payloads.
 * Protects against:
 * - Non-HTTPS protocols (http:, javascript:, data:, file:, ftp:, ws:, etc.)
 * - Localhost, loopback, RFC 1918 private networks, CGNAT, link-local / cloud metadata IPs
 * - Raw IPv4 and IPv6 address literals (including hex/octal/integer & IPv4-mapped IPv6 forms)
 * - Internal/private DNS suffixes (.local, .internal, .localhost, .arpa, .lan, .corp, etc.)
 * - Public-looking FQDNs whose DNS A / AAAA records resolve to any non-public IPv4 or IPv6 address
 * - Embedded userinfo credentials, non-443 ports, fragments, backslashes, control chars
 * - Path traversal and open-redirect / proxy-target URLs in path or query parameters
 * - Malformed or invalid RFC 8291 P-256 (p256dh) and 16-byte authentication secret (auth) keys
 *
 * ============================================================================
 * PHASE 2C OUTBOUND DELIVERY SECURITY DESIGN NOTE (DOCUMENTATION ONLY)
 * ============================================================================
 * Phase 2B stores subscriptions only and performs ZERO outbound HTTP requests.
 * Registration-time DNS validation (F-1) prevents obviously unsafe hostnames
 * from being stored, but CANNOT alone prevent DNS rebinding or HTTP 3xx
 * redirects at delivery time. Before Phase 2C sends ANY outbound Web Push
 * request, the delivery transport MUST enforce ALL of the following controls:
 *
 * 1. Shared Outbound HTTPS Transport with Socket-Level Validated DNS IP Pinning:
 *    Inject a single hardened `https.Agent` (or custom socket `lookup` callback)
 *    into the outbound push client so TCP/TLS connects ONLY to an IP address
 *    validated in the exact same lookup callback that initiated the socket dial.
 * 2. Preserve Original Hostname for TLS SNI & Certificate Verification:
 *    Pass the validated public FQDN as TLS `servername` (SNI) and HTTP `Host`
 *    header while dialing the pinned validated IP, keeping full certificate
 *    chain and hostname verification enabled (`rejectUnauthorized: true`).
 * 3. Reject All HTTP Redirects:
 *    Never follow `301`, `302`, `303`, `307`, or `308` responses or `Location`
 *    headers (RFC 8030 push delivery does not require following redirects;
 *    treat any 3xx status as a non-retryable delivery failure).
 * 4. Revalidate DNS on Every Delivery Connection:
 *    Re-resolve all A and AAAA records with `{ all: true, verbatim: true }`
 *    under a bounded timeout inside the socket `lookup` hook at delivery time.
 * 5. Fail Closed on Any Private or Non-Public DNS Answer:
 *    Validate EVERY returned IPv4 and IPv6 address with
 *    `isPrivateOrReservedIpAddress()`; abort the connection if ANY address is
 *    non-public, malformed, empty, or if DNS resolution fails/times out.
 * 6. Prevent DNS Rebinding and TOCTOU:
 *    Never perform a separate pre-flight DNS lookup followed by an unpinned
 *    client dial; the pinned IP returned by the custom `lookup` callback is
 *    handed directly to Node's socket connect step, eliminating the TOCTOU
 *    window between validation and connection.
 * ============================================================================
 */

import crypto from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import net from 'node:net';

export const PUSH_ENDPOINT_MAX_LENGTH = 2048;
export const PUSH_P256DH_MAX_LENGTH = 256;
export const PUSH_AUTH_MAX_LENGTH = 128;
export const PUSH_DEVICE_LABEL_MAX_LENGTH = 120;
export const PUSH_PLATFORM_MAX_LENGTH = 32;
export const PUSH_ENDPOINT_HASH_REGEX = /^[0-9a-f]{64}$/;
export const PUSH_DNS_LOOKUP_TIMEOUT_MS = 2500;
const MIN_PUSH_DNS_TIMEOUT_MS = 100;
const MAX_PUSH_DNS_TIMEOUT_MS = 5000;

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+={0,2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const WHITESPACE_REGEX = /\s/;
const SAFE_DNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VALID_PUBLIC_TLD_REGEX = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const SAFE_PLATFORM_REGEX = /^[A-Z0-9_-]{1,32}$/;
const UNSAFE_EMBEDDED_URL_PATTERN = /(?:^|[^a-z0-9+.-])(?:https?|ftp|file|gopher|javascript|data|ws|wss):\/\//i;
const UNSAFE_SCHEME_PREFIX_PATTERN = /^(?:https?|ftp|file|gopher|javascript|data|ws|wss):/i;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

const BLOCKED_HOSTNAME_SUFFIXES: ReadonlyArray<string> = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.arpa',
  '.home',
  '.lan',
  '.corp',
  '.intranet',
  '.localnet',
];

export type PushEndpointValidationResult =
  | { valid: true; normalizedEndpoint: string }
  | { valid: false; code: string; message: string };

export interface PushDnsLookupAddress {
  address: string;
  family: number;
}

export type PushDnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<PushDnsLookupAddress[]>;

export interface ValidatePushEndpointDnsOptions {
  timeoutMs?: number;
  lookupFn?: PushDnsLookupFn;
}

export type PushEndpointDnsValidationResult =
  | {
      valid: true;
      normalizedEndpoint: string;
      hostname: string;
      resolvedAddresses: string[];
    }
  | { valid: false; code: string; message: string };

export type PushKeyValidationResult =
  | { valid: true; p256dh: string; auth: string }
  | { valid: false; code: string; message: string };

/**
 * Checks whether an IPv4 dotted-quad string falls within loopback, private (RFC 1918),
 * link-local / cloud metadata (169.254.0.0/16), CGNAT, unspecified, multicast, or reserved ranges.
 */
export function isPrivateOrReservedIpv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return true;
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;

  // 0.0.0.0/8 (This network / unspecified)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (Loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (Link-local & Cloud Metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF Protocol Assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.88.99.0/24 (Deprecated 6to4 Relay Anycast, RFC 7526)
  if (a === 192 && b === 88 && c === 99) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved / Broadcast)
  if (a >= 224) return true;

  return false;
}

/**
 * Expands a valid IPv6 address (without brackets or zone identifiers) into 8 16-bit unsigned integers.
 * Returns null if invalid or if a zone identifier (%...) is present.
 */
function expandIpv6ToHextets(rawIp: string): number[] | null {
  if (!rawIp || rawIp.includes('%')) return null;
  const ip = rawIp.toLowerCase();
  if (!net.isIPv6(ip)) return null;

  // Handle dotted-quad IPv4 tail (e.g. ::ffff:127.0.0.1 or ::ffff:142.250.190.46)
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = ip.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Tail)) return null;
    const octets = ipv4Tail.split('.').map((p) => Number.parseInt(p, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];

  const missingCount = 8 - (left.length + right.length);
  if (doubleColonParts.length === 1 && missingCount !== 0) return null;
  if (doubleColonParts.length === 2 && missingCount < 1) return null;

  const fullParts = [...left, ...Array<string>(Math.max(0, missingCount)).fill('0'), ...right];
  if (fullParts.length !== 8) return null;

  const hextets: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

/**
 * Fail-closed IPv6 validation using a strict IANA Global Unicast (2000::/3) allow strategy.
 *
 * Unconditionally rejects everything outside 2000::/3, including:
 * - Unspecified (::/128) and Loopback (::1/128)
 * - IPv4-mapped (::ffff:0:0/96), deprecated IPv4-compatible (::0:0/96), and
 *   IPv4-translated (::ffff:0:0:0/96) forms (never bypasses IPv4 validation)
 * - NAT64 well-known (64:ff9b::/96) and NAT64 local-use (64:ff9b:1::/48)
 * - Discard-Only (100::/64)
 * - Unique Local Addresses (fc00::/7)
 * - Link-local (fe80::/10) and deprecated site-local (fec0::/10)
 * - Multicast (ff00::/8)
 * - All unallocated / reserved non-global IPv6 prefixes
 *
 * Within 2000::/3, also explicitly rejects special-use / transition / documentation ranges:
 * - 2001::/23 (IETF Protocol Assignments, Teredo 2001:0000::/32, Benchmarking 2001:2::/48,
 *   AMT 2001:3::/32, AS112-v6 2001:4:112::/48, ORCHID / ORCHIDv2 2001:10::/28 & 2001:20::/28)
 * - 2001:db8::/32 (Documentation, RFC 3849)
 * - 2002::/16 (6to4 IPv4-embedding transition range, RFC 3056)
 * - 3fff::/20 (Documentation, RFC 9637)
 */
export function isPrivateOrReservedIpv6(rawIp: string): boolean {
  const trimmed = rawIp.trim();
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;

  // Zone-scoped IPv6 addresses (e.g. fe80::1%eth0) are never globally routable
  if (!unbracketed || unbracketed.includes('%')) return true;

  const hextets = expandIpv6ToHextets(unbracketed);
  if (!hextets) return true;

  // Fail-closed global unicast allow gate: ONLY 2000::/3 (0x2000..0x3fff) may be globally routable.
  // Automatically rejects ::, ::1, ::ffff:0:0/96, ::ffff:0:0:0/96, ::0:0/96, 64:ff9b::/96,
  // 64:ff9b:1::/48, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8, and all reserved space.
  if ((hextets[0] & 0xe000) !== 0x2000) {
    return true;
  }

  // 2001::/23 (IETF Protocol Assignments, Teredo, Benchmarking, ORCHID, ORCHIDv2, etc.)
  if (hextets[0] === 0x2001 && (hextets[1] & 0xfe00) === 0x0000) {
    return true;
  }

  // 2001:db8::/32 (Documentation, RFC 3849)
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 transition prefix embedding IPv4 addresses, RFC 3056)
  if (hextets[0] === 0x2002) {
    return true;
  }

  // 3fff::/20 (Documentation, RFC 9637)
  if (hextets[0] === 0x3fff && (hextets[1] & 0xf000) === 0x0000) {
    return true;
  }

  return false;
}

/**
 * Reusable fail-closed IP safety helper (for Phase 2B DNS validation and Phase 2C delivery IP pinning).
 */
export function isPrivateOrReservedIpAddress(rawIp: string): boolean {
  if (typeof rawIp !== 'string') return true;
  const trimmed = rawIp.trim();
  const unbracketed =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (!unbracketed || unbracketed.includes('%')) return true;
  const family = net.isIP(unbracketed);
  if (family === 4) return isPrivateOrReservedIpv4(unbracketed);
  if (family === 6) return isPrivateOrReservedIpv6(unbracketed);
  return true;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractRawPathFromUrl(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx < 0) return '';
  const afterScheme = rawUrl.slice(schemeIdx + 3);
  const pathStart = afterScheme.indexOf('/');
  if (pathStart < 0) return '';
  const pathAndRest = afterScheme.slice(pathStart);
  const queryOrHashIdx = pathAndRest.search(/[?#]/);
  return queryOrHashIdx >= 0 ? pathAndRest.slice(0, queryOrHashIdx) : pathAndRest;
}

function containsUnsafeRedirectOrTraversal(rawUrl: string, parsed: URL): boolean {
  // Check raw (pre-WHATWG canonicalization) and normalized/decoded pathnames for
  // dot-segment traversal (..), protocol-relative slashes (//), or embedded URL schemes.
  const rawPath = extractRawPathFromUrl(rawUrl);
  const decodedRawPath = safeDecodeURIComponent(rawPath);
  const doubleDecodedRawPath = safeDecodeURIComponent(decodedRawPath);
  const decodedPath = safeDecodeURIComponent(parsed.pathname);
  const doubleDecodedPath = safeDecodeURIComponent(decodedPath);

  for (const candidate of [
    rawPath,
    decodedRawPath,
    doubleDecodedRawPath,
    parsed.pathname,
    decodedPath,
    doubleDecodedPath,
  ]) {
    if (!candidate) continue;
    if (candidate.includes('\\')) return true;
    if (candidate.includes('//')) return true;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(candidate)) return true;
    if (UNSAFE_EMBEDDED_URL_PATTERN.test(candidate)) return true;
  }

  // Inspect query parameters for embedded redirect/proxy URLs while preserving opaque push tokens
  for (const [, rawVal] of parsed.searchParams.entries()) {
    const decodedVal = safeDecodeURIComponent(rawVal).trim();
    const doubleDecodedVal = safeDecodeURIComponent(decodedVal).trim();

    for (const candidate of [rawVal.trim(), decodedVal, doubleDecodedVal]) {
      if (!candidate) continue;
      if (candidate.includes('\\')) return true;
      if (candidate.startsWith('//')) return true;
      if (UNSAFE_SCHEME_PREFIX_PATTERN.test(candidate)) return true;
      if (UNSAFE_EMBEDDED_URL_PATTERN.test(candidate)) return true;
    }
  }

  return false;
}

/**
 * Strictly validates a Web Push endpoint URL before hashing or encrypting.
 * Enforces HTTPS, default port 443, public FQDN (no raw IP literals, localhost,
 * private/link-local/internal hosts), no embedded credentials, no fragments,
 * no path traversal, and no embedded redirect targets.
 */
export function validatePushEndpointUrl(rawEndpoint: unknown): PushEndpointValidationResult {
  if (typeof rawEndpoint !== 'string') {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint must be a valid HTTPS URL string.',
    };
  }

  const trimmed = rawEndpoint.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint is required.',
    };
  }

  if (trimmed.length > PUSH_ENDPOINT_MAX_LENGTH) {
    return {
      valid: false,
      code: 'PUSH_ENDPOINT_TOO_LONG',
      message: `Push subscription endpoint exceeds maximum allowed length of ${PUSH_ENDPOINT_MAX_LENGTH} characters.`,
    };
  }

  if (
    CONTROL_CHAR_REGEX.test(trimmed) ||
    WHITESPACE_REGEX.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint contains disallowed characters.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint is not a valid URL.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT_PROTOCOL',
      message: 'Push subscription endpoint must use the HTTPS protocol.',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint must not include embedded credentials.',
    };
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT_PORT',
      message: 'Push subscription endpoint must use the standard HTTPS port (443).',
    };
  }

  if (parsed.hash !== '') {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint must not include URL fragments.',
    };
  }

  if (!parsed.pathname || parsed.pathname === '/' || parsed.pathname.length < 2) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint must include a valid subscription path.',
    };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.endsWith('.') || rawHost.startsWith('.') || rawHost.includes('..')) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT_HOST',
      message: 'Push subscription endpoint hostname is invalid.',
    };
  }

  const unbracketedHost =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  // Reject ALL IP literals (IPv4 dotted-quad, WHATWG-canonicalized hex/octal/integer IPv4,
  // IPv6 loopback/private/link-local/mapped/public). Real Web Push services always use public FQDNs.
  if (net.isIP(unbracketedHost) !== 0) {
    return {
      valid: false,
      code: 'UNSAFE_PUSH_ENDPOINT_HOST',
      message: 'Push subscription endpoint must use a public HTTPS domain name, not an IP address.',
    };
  }

  if (
    BLOCKED_HOSTNAMES.has(unbracketedHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => unbracketedHost.endsWith(suffix))
  ) {
    return {
      valid: false,
      code: 'UNSAFE_PUSH_ENDPOINT_HOST',
      message: 'Push subscription endpoint cannot target localhost or private internal hosts.',
    };
  }

  const labels = unbracketedHost.split('.');
  if (labels.length < 2) {
    return {
      valid: false,
      code: 'UNSAFE_PUSH_ENDPOINT_HOST',
      message: 'Push subscription endpoint must use a fully qualified public domain name.',
    };
  }

  for (const label of labels) {
    if (!SAFE_DNS_LABEL_REGEX.test(label)) {
      return {
        valid: false,
        code: 'INVALID_PUSH_ENDPOINT_HOST',
        message: 'Push subscription endpoint hostname contains invalid DNS labels.',
      };
    }
  }

  const tld = labels[labels.length - 1];
  if (!VALID_PUBLIC_TLD_REGEX.test(tld)) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT_HOST',
      message: 'Push subscription endpoint hostname must have a valid public top-level domain.',
    };
  }

  if (containsUnsafeRedirectOrTraversal(trimmed, parsed)) {
    return {
      valid: false,
      code: 'UNSAFE_PUSH_ENDPOINT_REDIRECT',
      message: 'Push subscription endpoint contains disallowed path traversal or redirect parameters.',
    };
  }

  // Safe authority-only canonicalization (F-5):
  // Normalize scheme to lowercase "https://", lowercase public FQDN hostname, and strip
  // redundant explicit default HTTPS port ":443", while preserving raw path & query token
  // bytes verbatim (zero URL encoding/decoding or rewriting of opaque browser push tokens).
  const schemeIdx = trimmed.indexOf('://');
  const pathStart = schemeIdx >= 0 ? trimmed.indexOf('/', schemeIdx + 3) : -1;
  if (pathStart < 0) {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint must include a valid subscription path.',
    };
  }
  const rawPathAndQuery = trimmed.slice(pathStart);
  const canonicalEndpoint = `https://${unbracketedHost}${rawPathAndQuery}`;

  return { valid: true, normalizedEndpoint: canonicalEndpoint };
}

/**
 * Asynchronous DNS A and AAAA validation for push subscription endpoints (F-1).
 *
 * Performs full synchronous URL/authority validation first, then resolves all A and AAAA
 * records via `dns.promises.lookup(hostname, { all: true, verbatim: true })` under a
 * strict bounded timeout (~2.5s). Fails closed on timeout, DNS error, empty/malformed
 * responses, or if ANY returned IPv4 or IPv6 address is non-public or special-use.
 *
 * Never logs raw push endpoint tokens or secrets and never performs outbound HTTP requests.
 */
export async function validatePushEndpointDns(
  rawEndpoint: unknown,
  options?: ValidatePushEndpointDnsOptions
): Promise<PushEndpointDnsValidationResult> {
  const urlCheck = validatePushEndpointUrl(rawEndpoint);
  if ('code' in urlCheck) {
    return urlCheck;
  }

  let hostname: string;
  try {
    hostname = new URL(urlCheck.normalizedEndpoint).hostname.toLowerCase();
  } catch {
    return {
      valid: false,
      code: 'INVALID_PUSH_ENDPOINT',
      message: 'Push subscription endpoint is not a valid URL.',
    };
  }

  const rawTimeout = options?.timeoutMs ?? PUSH_DNS_LOOKUP_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.min(Math.max(Math.trunc(rawTimeout), MIN_PUSH_DNS_TIMEOUT_MS), MAX_PUSH_DNS_TIMEOUT_MS)
      : PUSH_DNS_LOOKUP_TIMEOUT_MS;

  const lookupFn: PushDnsLookupFn =
    options?.lookupFn ??
    ((host, lookupOpts) =>
      dnsPromises.lookup(host, lookupOpts) as Promise<PushDnsLookupAddress[]>);

  const timeoutSentinel = Symbol('PUSH_DNS_TIMEOUT');
  let timer: ReturnType<typeof setTimeout> | undefined;

  let records: PushDnsLookupAddress[] | typeof timeoutSentinel;
  try {
    const lookupPromise = Promise.resolve().then(() =>
      lookupFn(hostname, { all: true, verbatim: true })
    );
    // Prevent unhandled rejection if lookup rejects after timeout wins the race
    lookupPromise.catch(() => undefined);

    const timeoutPromise = new Promise<typeof timeoutSentinel>((resolve) => {
      timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
    });

    records = await Promise.race([lookupPromise, timeoutPromise]);
  } catch {
    return {
      valid: false,
      code: 'PUSH_ENDPOINT_DNS_FAILED',
      message: 'Push subscription endpoint host could not be resolved.',
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  if (records === timeoutSentinel) {
    return {
      valid: false,
      code: 'PUSH_ENDPOINT_DNS_TIMEOUT',
      message: 'Push subscription endpoint host resolution timed out.',
    };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return {
      valid: false,
      code: 'PUSH_ENDPOINT_DNS_EMPTY',
      message: 'Push subscription endpoint host did not resolve to any valid public IP address.',
    };
  }

  const resolvedAddresses: string[] = [];
  const seen = new Set<string>();

  for (const entry of records) {
    if (!entry || typeof entry !== 'object') {
      return {
        valid: false,
        code: 'PUSH_ENDPOINT_DNS_INVALID',
        message: 'Push subscription endpoint host returned a malformed DNS response.',
      };
    }

    const rawAddr = (entry as { address?: unknown }).address;
    const rawFamily = (entry as { family?: unknown }).family;

    if (typeof rawAddr !== 'string' || (rawFamily !== 4 && rawFamily !== 6)) {
      return {
        valid: false,
        code: 'PUSH_ENDPOINT_DNS_INVALID',
        message: 'Push subscription endpoint host returned an ambiguous DNS record.',
      };
    }

    const trimmedAddr = rawAddr.trim();
    if (!trimmedAddr || trimmedAddr.includes('%')) {
      return {
        valid: false,
        code: 'PUSH_ENDPOINT_DNS_INVALID',
        message: 'Push subscription endpoint host returned an invalid IP address.',
      };
    }

    const detectedFamily = net.isIP(trimmedAddr);
    if (detectedFamily !== rawFamily) {
      return {
        valid: false,
        code: 'PUSH_ENDPOINT_DNS_INVALID',
        message: 'Push subscription endpoint host returned an inconsistent DNS address family.',
      };
    }

    if (isPrivateOrReservedIpAddress(trimmedAddr)) {
      return {
        valid: false,
        code: 'UNSAFE_PUSH_ENDPOINT_HOST',
        message:
          'Push subscription endpoint host resolved to a disallowed private or reserved network address.',
      };
    }

    if (!seen.has(trimmedAddr)) {
      seen.add(trimmedAddr);
      resolvedAddresses.push(trimmedAddr);
    }
  }

  if (resolvedAddresses.length === 0) {
    return {
      valid: false,
      code: 'PUSH_ENDPOINT_DNS_EMPTY',
      message: 'Push subscription endpoint host did not resolve to any valid public IP address.',
    };
  }

  return {
    valid: true,
    normalizedEndpoint: urlCheck.normalizedEndpoint,
    hostname,
    resolvedAddresses,
  };
}

let p256ValidatorEcdh: crypto.ECDH | null = null;

function getP256ValidatorEcdh(): crypto.ECDH {
  if (!p256ValidatorEcdh) {
    const ecdh = crypto.createECDH('prime256v1');
    // Deterministic valid non-zero P-256 scalar used strictly for curve-point validation
    ecdh.setPrivateKey(Buffer.alloc(32, 1));
    p256ValidatorEcdh = ecdh;
  }
  return p256ValidatorEcdh;
}

/**
 * Verifies that a 65-byte uncompressed public key (0x04 || x || y) represents a valid
 * non-infinity point on the NIST P-256 (prime256v1) elliptic curve (F-LOW-2).
 */
export function isValidUncompressedP256PublicKey(pubKeyBytes: Buffer): boolean {
  if (!Buffer.isBuffer(pubKeyBytes) || pubKeyBytes.length !== 65 || pubKeyBytes[0] !== 0x04) {
    return false;
  }
  try {
    getP256ValidatorEcdh().computeSecret(pubKeyBytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly validates RFC 8291 browser Web Push encryption keys:
 * - p256dh: Base64URL string decoding to an uncompressed 65-byte valid point on P-256 (leading byte 0x04)
 * - auth: Base64URL string decoding to a 16-byte (128-bit) authentication secret
 */
export function validatePushKeyMaterial(
  rawP256dh: unknown,
  rawAuth: unknown
): PushKeyValidationResult {
  if (typeof rawP256dh !== 'string' || typeof rawAuth !== 'string') {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription keys (p256dh and auth) must be valid strings.',
    };
  }

  const p256dh = rawP256dh.trim();
  const auth = rawAuth.trim();

  if (
    !p256dh ||
    p256dh.length > PUSH_P256DH_MAX_LENGTH ||
    !BASE64URL_REGEX.test(p256dh)
  ) {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription p256dh key must be a valid Base64URL string.',
    };
  }

  if (!auth || auth.length > PUSH_AUTH_MAX_LENGTH || !BASE64URL_REGEX.test(auth)) {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription auth key must be a valid Base64URL string.',
    };
  }

  const p256dhBytes = Buffer.from(p256dh, 'base64url');
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription p256dh key must decode to a 65-byte uncompressed P-256 public key.',
    };
  }

  if (!isValidUncompressedP256PublicKey(p256dhBytes)) {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription p256dh key is not a valid point on the P-256 elliptic curve.',
    };
  }

  const authBytes = Buffer.from(auth, 'base64url');
  if (authBytes.length !== 16) {
    return {
      valid: false,
      code: 'INVALID_PUSH_KEYS',
      message: 'Push subscription auth secret must decode to exactly 16 bytes.',
    };
  }

  return { valid: true, p256dh, auth };
}

export function isValidEndpointHash(raw: unknown): raw is string {
  return typeof raw === 'string' && PUSH_ENDPOINT_HASH_REGEX.test(raw);
}

export function validateOptionalDeviceLabel(
  raw: unknown
): { valid: true; value: string | null } | { valid: false; message: string } {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, message: 'deviceLabel must be a string when provided.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: true, value: null };
  }
  if (trimmed.length > PUSH_DEVICE_LABEL_MAX_LENGTH || CONTROL_CHAR_REGEX.test(trimmed)) {
    return {
      valid: false,
      message: `deviceLabel must be at most ${PUSH_DEVICE_LABEL_MAX_LENGTH} printable characters.`,
    };
  }
  return { valid: true, value: trimmed };
}

export function validateOptionalPlatform(
  raw: unknown
): { valid: true; value: string | null } | { valid: false; message: string } {
  if (raw === undefined || raw === null) {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, message: 'platform must be a string when provided.' };
  }
  const normalized = raw.trim().toUpperCase();
  if (normalized.length === 0) {
    return { valid: true, value: null };
  }
  if (normalized.length > PUSH_PLATFORM_MAX_LENGTH || !SAFE_PLATFORM_REGEX.test(normalized)) {
    return {
      valid: false,
      message: `platform must be 1-${PUSH_PLATFORM_MAX_LENGTH} uppercase alphanumeric, dash, or underscore characters.`,
    };
  }
  return { valid: true, value: normalized };
}
