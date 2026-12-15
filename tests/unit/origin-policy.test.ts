import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import {
  normalizeHttpOrigin,
  normalizeRefererOrigin,
  parseAllowedOrigins,
  parseConfiguredAppOrigin,
  getTrustedProxyHops,
  isHttpsRequest,
  resolveTrustedRequestOrigins,
} from '../../src/server/security/origin.policy.js';
import {
  createApp,
  normalizeCorsOrigin,
  parseAllowedOrigins as appParseAllowedOrigins,
} from '../../src/server/app.js';

function makeMockReq(params?: {
  headers?: Record<string, string | string[] | undefined>;
  trustProxy?: unknown;
  encrypted?: boolean;
  appAllowedOrigins?: ReadonlySet<string>;
}): Pick<Request, 'app' | 'headers' | 'socket'> {
  const locals: Record<string, unknown> = {};
  if (params?.appAllowedOrigins !== undefined) {
    locals.allowedOrigins = params.appAllowedOrigins;
  }
  return {
    headers: (params?.headers ?? {}) as Request['headers'],
    socket: { encrypted: params?.encrypted ?? false } as unknown as Request['socket'],
    app: {
      get: (key: string) => (key === 'trust proxy' ? params?.trustProxy : undefined),
      locals,
    } as unknown as Request['app'],
  };
}

describe('M-02 Batch 1 — Shared Canonical Origin Policy & Safe HTTPS Detection', () => {
  const originalEnv = {
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    APP_URL: process.env.APP_URL,
    COOKIE_SECURE: process.env.COOKIE_SECURE,
    TRUST_PROXY_HOPS: process.env.TRUST_PROXY_HOPS,
  };

  beforeEach(() => {
    delete process.env.ALLOWED_ORIGINS;
    delete process.env.APP_URL;
    delete process.env.COOKIE_SECURE;
    delete process.env.TRUST_PROXY_HOPS;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  describe('H-01 re-export parity', () => {
    it('re-exports normalizeHttpOrigin as normalizeCorsOrigin and parseAllowedOrigins identically from app.ts', () => {
      expect(normalizeCorsOrigin).toBe(normalizeHttpOrigin);
      expect(appParseAllowedOrigins).toBe(parseAllowedOrigins);

      const app = createApp({ allowedOrigins: 'https://erp.example.com, http://localhost:5173/' });
      expect(app.locals.allowedOrigins).toBeInstanceOf(Set);
      expect(Array.from(app.locals.allowedOrigins as ReadonlySet<string>)).toEqual([
        'https://erp.example.com',
        'http://localhost:5173',
      ]);
    });
  });

  describe('normalizeHttpOrigin', () => {
    it('normalizes valid canonical http/https origins including default and non-default ports', () => {
      expect(normalizeHttpOrigin('https://ERP.Example.COM')).toBe('https://erp.example.com');
      expect(normalizeHttpOrigin('https://erp.example.com:443')).toBe('https://erp.example.com');
      expect(normalizeHttpOrigin('http://erp.example.com:80')).toBe('http://erp.example.com');
      expect(normalizeHttpOrigin('https://erp.example.com:8443')).toBe('https://erp.example.com:8443');
      expect(normalizeHttpOrigin('http://localhost:3000')).toBe('http://localhost:3000');
      expect(normalizeHttpOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
      expect(normalizeHttpOrigin('http://[::1]:3000')).toBe('http://[::1]:3000');
    });

    it('rejects missing, blank, whitespace, null, wildcards, non-http(s) schemes, credentials, paths, queries, and fragments', () => {
      const invalid = [
        '',
        '   ',
        'null',
        'NULL',
        '*',
        'https://*.example.com',
        'ftp://erp.example.com',
        'ws://erp.example.com',
        'wss://erp.example.com',
        'javascript://erp.example.com/%0aalert(1)',
        'javascript:alert(1)',
        'data:text/html,<h1>x</h1>',
        'file:///etc/passwd',
        'https://user:pass@erp.example.com',
        'https://erp.example.com/api',
        'https://erp.example.com/',
        'https://erp.example.com?a=1',
        'https://erp.example.com#hash',
        ' https://erp.example.com',
        'https://erp.example.com ',
        'erp.example.com',
        'not-a-url',
      ];

      for (const candidate of invalid) {
        expect(normalizeHttpOrigin(candidate), `Expected "${candidate}" to be rejected`).toBeNull();
      }
      expect(normalizeHttpOrigin(null as unknown as string)).toBeNull();
      expect(normalizeHttpOrigin(undefined as unknown as string)).toBeNull();
    });

    it('supports allowTrailingSlash only for single trailing slash in config entries', () => {
      expect(normalizeHttpOrigin('https://erp.example.com/', { allowTrailingSlash: true })).toBe(
        'https://erp.example.com'
      );
      expect(
        normalizeHttpOrigin('https://erp.example.com//', { allowTrailingSlash: true })
      ).toBeNull();
      expect(
        normalizeHttpOrigin('https://erp.example.com/api/', { allowTrailingSlash: true })
      ).toBeNull();
    });
  });

  describe('normalizeRefererOrigin', () => {
    it('extracts canonical origin from valid http/https Referer URLs with paths, queries, and fragments', () => {
      expect(
        normalizeRefererOrigin('https://ERP.Example.com:443/accounting/journals?page=2#top')
      ).toBe('https://erp.example.com');
      expect(normalizeRefererOrigin('http://localhost:3000/login')).toBe('http://localhost:3000');
      expect(normalizeRefererOrigin('https://erp.example.com:8443/setup')).toBe(
        'https://erp.example.com:8443'
      );
    });

    it('rejects empty, null, non-http(s), credentialed, whitespace-containing, and malformed Referer URLs', () => {
      const invalid = [
        '',
        '   ',
        'null',
        'ftp://erp.example.com/file',
        'javascript://erp.example.com/%0aalert(1)',
        'data:text/html,abc',
        'file:///C:/index.html',
        'https://user:pass@erp.example.com/app',
        'https://erp.example.com/path with space',
        'https://erp.example.com/\tinvalid',
        'not-a-valid-referer',
      ];

      for (const candidate of invalid) {
        expect(
          normalizeRefererOrigin(candidate),
          `Expected Referer "${candidate}" to be rejected`
        ).toBeNull();
      }
    });
  });

  describe('parseAllowedOrigins & parseConfiguredAppOrigin', () => {
    it('deduplicates valid entries and fails closed on invalid or wildcard entries', () => {
      const set = parseAllowedOrigins(
        'https://erp.example.com, https://ERP.EXAMPLE.COM:443/, *, https://*.example.com, null, http://localhost:5173'
      );
      expect(Array.from(set)).toEqual(['https://erp.example.com', 'http://localhost:5173']);
    });

    it('parses valid APP_URL origins and ignores template placeholders, wildcards, credentials, and queries', () => {
      expect(parseConfiguredAppOrigin('https://erp.example.com')).toBe('https://erp.example.com');
      expect(parseConfiguredAppOrigin('https://erp.example.com/')).toBe('https://erp.example.com');
      expect(parseConfiguredAppOrigin('https://erp.example.com/coreerp')).toBe(
        'https://erp.example.com'
      );
      expect(parseConfiguredAppOrigin('http://localhost:3000')).toBe('http://localhost:3000');

      expect(parseConfiguredAppOrigin(undefined)).toBeNull();
      expect(parseConfiguredAppOrigin('')).toBeNull();
      expect(parseConfiguredAppOrigin('MY_APP_URL')).toBeNull();
      expect(parseConfiguredAppOrigin('https://*.example.com')).toBeNull();
      expect(parseConfiguredAppOrigin('https://user:pass@erp.example.com')).toBeNull();
      expect(parseConfiguredAppOrigin('https://erp.example.com?foo=bar')).toBeNull();
      expect(parseConfiguredAppOrigin('https://erp.example.com#hash')).toBeNull();
      expect(parseConfiguredAppOrigin('ftp://erp.example.com')).toBeNull();
    });
  });

  describe('getTrustedProxyHops & isHttpsRequest (deployment-safe HTTPS detection)', () => {
    it('always returns true for direct TLS sockets regardless of proxy headers', () => {
      const req = makeMockReq({
        encrypted: true,
        trustProxy: false,
        headers: { 'x-forwarded-proto': 'http' },
      });
      expect(isHttpsRequest(req)).toBe(true);
    });

    it('honors explicit COOKIE_SECURE deployment override before forwarded headers', () => {
      const httpReq = makeMockReq({
        encrypted: false,
        trustProxy: false,
        headers: {},
      });
      expect(isHttpsRequest(httpReq, { cookieSecure: 'true' })).toBe(true);

      const proxiedHttpsReq = makeMockReq({
        encrypted: false,
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'https' },
      });
      expect(isHttpsRequest(proxiedHttpsReq, { cookieSecure: 'false' })).toBe(false);
    });

    it('ignores X-Forwarded-Proto completely when Express trust proxy is disabled', () => {
      const req = makeMockReq({
        encrypted: false,
        trustProxy: false,
        headers: { 'x-forwarded-proto': 'https' },
      });
      expect(getTrustedProxyHops(req)).toBe(0);
      expect(isHttpsRequest(req)).toBe(false);

      // Even if TRUST_PROXY_HOPS is set in env, explicit trust proxy=false wins
      process.env.TRUST_PROXY_HOPS = '2';
      expect(getTrustedProxyHops(req)).toBe(0);
      expect(isHttpsRequest(req)).toBe(false);
    });

    it('supports single-hop trusted proxy while blocking leftmost X-Forwarded-Proto spoofing', () => {
      // Single clean value from trusted proxy (e.g., Cloud Run / Nginx proxy_set_header)
      const singleHttps = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'https' },
      });
      expect(isHttpsRequest(singleHttps)).toBe(true);

      const singleHttp = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'http' },
      });
      expect(isHttpsRequest(singleHttp)).toBe(false);

      // Client prepends forged "https" before single HTTP proxy appending "http" -> rightmost trusted hop is "http"
      const forgedLeftmost = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'https, http' },
      });
      expect(isHttpsRequest(forgedLeftmost)).toBe(false);

      // Client prepends "http" before single HTTPS proxy appending "https" -> trusted hop is "https"
      const clientHttpBehindHttpsProxy = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'http, https' },
      });
      expect(isHttpsRequest(clientHttpBehindHttpsProxy)).toBe(true);
    });

    it('supports multi-hop CDN -> internal HTTP proxy chains when TRUST_PROXY_HOPS=2 while still blocking leftmost spoofing', () => {
      // 2 trusted hops: Outer CDN (https) -> Internal Nginx (http) -> Node
      const multiHopLegit = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'https, http' },
      });
      expect(isHttpsRequest(multiHopLegit, { trustProxyHops: 2 })).toBe(true);

      // Attacker prepends "https" before 2 HTTP proxies -> tokens = [https, http, http], index 3-2 = 1 ("http") -> false
      const multiHopForged = makeMockReq({
        trustProxy: 1,
        headers: { 'x-forwarded-proto': 'https, http, http' },
      });
      expect(isHttpsRequest(multiHopForged, { trustProxyHops: 2 })).toBe(false);
    });

    it('fails closed on empty or malformed X-Forwarded-Proto tokens', () => {
      for (const badProto of ['', '   ', 'https, ', ',https', 'ftp', 'https, javascript']) {
        const req = makeMockReq({
          trustProxy: 1,
          headers: { 'x-forwarded-proto': badProto },
        });
        expect(isHttpsRequest(req), `Expected proto "${badProto}" to fail closed`).toBe(false);
      }
    });
  });

  describe('resolveTrustedRequestOrigins', () => {
    it('combines ALLOWED_ORIGINS, APP_URL, and canonical Host + safe protocol while ignoring X-Forwarded-Host', () => {
      const req = makeMockReq({
        trustProxy: 1,
        headers: {
          host: 'erp.example.com:443',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'evil.attacker.example, erp.example.com',
        },
        appAllowedOrigins: parseAllowedOrigins('https://spa.example.com'),
      });

      const trusted = resolveTrustedRequestOrigins(req, {
        appUrl: 'https://portal.example.com/',
      });

      // Default :443 port normalized cleanly to https://erp.example.com
      expect(trusted.has('https://erp.example.com')).toBe(true);
      expect(trusted.has('https://spa.example.com')).toBe(true);
      expect(trusted.has('https://portal.example.com')).toBe(true);
      // X-Forwarded-Host must NEVER enter the trusted set
      expect(trusted.has('https://evil.attacker.example')).toBe(false);
      // Scheme mismatch must NOT be present
      expect(trusted.has('http://erp.example.com')).toBe(false);
    });

    it('preserves non-default local dev ports and ignores malformed Host headers', () => {
      const localReq = makeMockReq({
        trustProxy: 1,
        headers: { host: 'localhost:3000' },
      });
      const localTrusted = resolveTrustedRequestOrigins(localReq);
      expect(Array.from(localTrusted)).toEqual(['http://localhost:3000']);

      const malformedHostReq = makeMockReq({
        trustProxy: 1,
        headers: { host: 'evil.com@erp.example.com' },
      });
      const malformedTrusted = resolveTrustedRequestOrigins(malformedHostReq);
      expect(malformedTrusted.size).toBe(0);
    });
  });
});
