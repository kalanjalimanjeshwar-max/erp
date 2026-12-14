import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import {
  createApp,
  normalizeCorsOrigin,
  parseAllowedOrigins,
} from '../../src/server/app.js';

describe('H-01 — Strict Credentialed CORS Allowlist Security Tests', () => {
  const originalAllowedOrigins = process.env.ALLOWED_ORIGINS;

  beforeEach(() => {
    delete process.env.ALLOWED_ORIGINS;
  });

  afterEach(() => {
    if (originalAllowedOrigins === undefined) {
      delete process.env.ALLOWED_ORIGINS;
    } else {
      process.env.ALLOWED_ORIGINS = originalAllowedOrigins;
    }
  });

  describe('Origin parsing & normalization invariants', () => {
    it('normalizes valid exact http/https origins and rejects wildcards, paths, queries, credentials, and null', () => {
      expect(normalizeCorsOrigin('https://erp.example.com')).toBe('https://erp.example.com');
      expect(normalizeCorsOrigin('https://ERP.Example.COM:443')).toBe('https://erp.example.com');
      expect(normalizeCorsOrigin('http://localhost:5173')).toBe('http://localhost:5173');
      expect(normalizeCorsOrigin('https://erp.example.com:8443')).toBe('https://erp.example.com:8443');

      // Invalid / hostile inputs must return null
      expect(normalizeCorsOrigin('*')).toBeNull();
      expect(normalizeCorsOrigin('https://*.example.com')).toBeNull();
      expect(normalizeCorsOrigin('null')).toBeNull();
      expect(normalizeCorsOrigin('javascript:alert(1)')).toBeNull();
      expect(normalizeCorsOrigin('file:///etc/passwd')).toBeNull();
      expect(normalizeCorsOrigin('https://erp.example.com/api')).toBeNull();
      expect(normalizeCorsOrigin('https://erp.example.com?foo=bar')).toBeNull();
      expect(normalizeCorsOrigin('https://erp.example.com#hash')).toBeNull();
      expect(normalizeCorsOrigin('https://user:pass@erp.example.com')).toBeNull();
      expect(normalizeCorsOrigin('erp.example.com')).toBeNull();
      expect(normalizeCorsOrigin(' https://erp.example.com ')).toBeNull();
      expect(normalizeCorsOrigin('https://erp.example.com/')).toBeNull();
    });

    it('parses comma-separated ALLOWED_ORIGINS safely while discarding invalid and wildcard entries', () => {
      const parsed = parseAllowedOrigins(
        'https://erp.example.com, https://admin.example.com:8443/, *, https://*.example.com, https://erp.example.com/subpath, null, http://localhost:5173'
      );

      expect(Array.from(parsed)).toEqual([
        'https://erp.example.com',
        'https://admin.example.com:8443',
        'http://localhost:5173',
      ]);
      expect(parsed.has('*')).toBe(false);
    });
  });

  describe('Express HTTP CORS enforcement (real createApp middleware)', () => {
    it('grants exact Access-Control-Allow-Origin and Access-Control-Allow-Credentials for an explicitly allowed origin via ALLOWED_ORIGINS env var', async () => {
      process.env.ALLOWED_ORIGINS = 'https://erp.example.com,https://admin.example.com:8443';
      const app = createApp();

      const res = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'https://erp.example.com');

      expect(res.headers['access-control-allow-origin']).toBe('https://erp.example.com');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      expect(String(res.headers['vary'] || '').toLowerCase()).toContain('origin');
      // Still protected by authentication middleware
      expect(res.status).toBe(401);

      const secondAllowed = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'https://admin.example.com:8443');

      expect(secondAllowed.headers['access-control-allow-origin']).toBe(
        'https://admin.example.com:8443'
      );
      expect(secondAllowed.headers['access-control-allow-credentials']).toBe('true');
    });

    it('never reflects an unlisted hostile origin and omits credentialed CORS headers', async () => {
      process.env.ALLOWED_ORIGINS = 'https://erp.example.com';
      const app = createApp();

      const res = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'https://evil.attacker.example');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      expect(String(res.headers['vary'] || '').toLowerCase()).toContain('origin');
    });

    it('never reflects arbitrary origins when ALLOWED_ORIGINS is unset or contains wildcards', async () => {
      const appUnset = createApp();
      const resUnset = await request(appUnset)
        .get('/api/auth/me')
        .set('Origin', 'https://arbitrary.example.org');

      expect(resUnset.headers['access-control-allow-origin']).toBeUndefined();
      expect(resUnset.headers['access-control-allow-credentials']).toBeUndefined();

      process.env.ALLOWED_ORIGINS = '*,https://*.example.com';
      const appWildcard = createApp();
      const resWildcard = await request(appWildcard)
        .get('/api/auth/me')
        .set('Origin', 'https://sub.example.com');

      expect(resWildcard.headers['access-control-allow-origin']).toBeUndefined();
      expect(resWildcard.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('rejects lookalike domains (prefix, suffix, subdomain, and substring lookalikes)', async () => {
      const app = createApp({ allowedOrigins: 'https://erp.example.com' });
      const lookalikes = [
        'https://erp.example.com.evil.com',
        'https://evil-erp.example.com',
        'https://sub.erp.example.com',
        'https://erp.example.co',
        'https://myerp.example.com',
        'https://erp.example.com@evil.com',
      ];

      for (const hostileOrigin of lookalikes) {
        const res = await request(app).get('/api/auth/me').set('Origin', hostileOrigin);
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
        expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      }
    });

    it('rejects origins with a different scheme', async () => {
      const app = createApp({
        allowedOrigins: 'https://erp.example.com,http://localhost:5173',
      });

      const httpDowngrade = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'http://erp.example.com');
      expect(httpDowngrade.headers['access-control-allow-origin']).toBeUndefined();
      expect(httpDowngrade.headers['access-control-allow-credentials']).toBeUndefined();

      const httpsMismatch = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'https://localhost:5173');
      expect(httpsMismatch.headers['access-control-allow-origin']).toBeUndefined();
      expect(httpsMismatch.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('rejects origins with a different port', async () => {
      const app = createApp({
        allowedOrigins: 'https://erp.example.com,http://localhost:5173',
      });

      const wrongHttpsPort = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'https://erp.example.com:8443');
      expect(wrongHttpsPort.headers['access-control-allow-origin']).toBeUndefined();
      expect(wrongHttpsPort.headers['access-control-allow-credentials']).toBeUndefined();

      const wrongLocalPort = await request(app)
        .get('/api/auth/me')
        .set('Origin', 'http://localhost:3000');
      expect(wrongLocalPort.headers['access-control-allow-origin']).toBeUndefined();
      expect(wrongLocalPort.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('never trusts X-Forwarded-Host to construct or expand the CORS allowlist', async () => {
      const app = createApp({ allowedOrigins: 'https://erp.example.com' });

      const res = await request(app)
        .get('/api/auth/me')
        .set('X-Forwarded-Host', 'evil.attacker.example')
        .set('X-Forwarded-Proto', 'https')
        .set('Origin', 'https://evil.attacker.example');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('handles requests without an Origin header safely without emitting allow-origin or credential headers', async () => {
      const app = createApp({ allowedOrigins: 'https://erp.example.com' });

      const res = await request(app).get('/api/auth/preview-status');

      expect(res.status).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('enforces the exact same allowlist on CORS preflight OPTIONS requests', async () => {
      const app = createApp({ allowedOrigins: 'https://erp.example.com' });

      // Allowed origin preflight succeeds with 204 and exact allow headers
      const allowedPreflight = await request(app)
        .options('/api/accounting/journals')
        .set('Origin', 'https://erp.example.com')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type');

      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers['access-control-allow-origin']).toBe(
        'https://erp.example.com'
      );
      expect(allowedPreflight.headers['access-control-allow-credentials']).toBe('true');
      expect(allowedPreflight.headers['access-control-allow-methods']).toBeDefined();

      // Unlisted / lookalike / wrong-scheme / wrong-port / null preflights are rejected with 403 and no CORS allow headers
      const disallowedOrigins = [
        'https://evil.example.com',
        'https://erp.example.com.evil.com',
        'http://erp.example.com',
        'https://erp.example.com:8443',
        'null',
      ];

      for (const badOrigin of disallowedOrigins) {
        const rejectedPreflight = await request(app)
          .options('/api/accounting/journals')
          .set('Origin', badOrigin)
          .set('Access-Control-Request-Method', 'POST');

        expect(rejectedPreflight.status).toBe(403);
        expect(rejectedPreflight.body?.error?.code).toBe('CORS_ORIGIN_FORBIDDEN');
        expect(rejectedPreflight.headers['access-control-allow-origin']).toBeUndefined();
        expect(rejectedPreflight.headers['access-control-allow-credentials']).toBeUndefined();
        expect(rejectedPreflight.headers['access-control-allow-methods']).toBeUndefined();
      }
    });

    it('preserves legitimate same-origin GET and POST behavior even when ALLOWED_ORIGINS is empty', async () => {
      const app = createApp();

      // Same-origin GET (no Origin header)
      const getRes = await request(app)
        .get('/api/auth/preview-status')
        .set('Host', 'erp.example.com');
      expect(getRes.status).toBe(200);
      expect(getRes.headers['access-control-allow-origin']).toBeUndefined();
      expect(getRes.headers['access-control-allow-credentials']).toBeUndefined();

      // Same-origin POST (browsers send Origin on same-origin POSTs)
      const postRes = await request(app)
        .post('/api/auth/logout')
        .set('Host', 'erp.example.com')
        .set('Origin', 'https://erp.example.com');
      expect(postRes.status).toBe(200);
      expect(postRes.headers['access-control-allow-origin']).toBeUndefined();
      expect(postRes.headers['access-control-allow-credentials']).toBeUndefined();
    });
  });
});
