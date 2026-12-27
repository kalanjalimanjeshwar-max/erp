import http from 'node:http';
import type { Express, NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { SetupService } from '../../src/server/services/setup.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';

interface ExpressStackLayer {
  name?: string;
  handle: (req: Request, res: Response, next: NextFunction) => unknown;
}

interface InstrumentedParsers {
  jsonParserSpy: ReturnType<typeof vi.fn>;
  rawParserSpy: ReturnType<typeof vi.fn>;
  jsonLayerCount: number;
  rawLayerCount: number;
  resetCounts: () => void;
}

function getAppStack(app: Express): ExpressStackLayer[] {
  const router = (app as unknown as { _router?: { stack?: ExpressStackLayer[] } })._router;
  return Array.isArray(router?.stack) ? router.stack : [];
}

/**
 * Directly instruments every Express `jsonParser` and `rawParser` layer on a real `createApp()`
 * instance so tests prove whether a request actually entered any body parser, in addition to
 * differential HTTP 403 vs. 400/413 assertions.
 */
function instrumentBodyParsers(app: Express): InstrumentedParsers {
  const stack = getAppStack(app);
  const jsonParserSpy = vi.fn();
  const rawParserSpy = vi.fn();
  let jsonLayerCount = 0;
  let rawLayerCount = 0;

  for (const layer of stack) {
    if (layer.name === 'jsonParser') {
      jsonLayerCount += 1;
      const originalHandle = layer.handle;
      layer.handle = function instrumentedJsonParser(req: Request, res: Response, next: NextFunction) {
        jsonParserSpy(req.method, req.originalUrl);
        return originalHandle.call(this, req, res, next);
      };
    } else if (layer.name === 'rawParser') {
      rawLayerCount += 1;
      const originalHandle = layer.handle;
      layer.handle = function instrumentedRawParser(req: Request, res: Response, next: NextFunction) {
        rawParserSpy(req.method, req.originalUrl);
        return originalHandle.call(this, req, res, next);
      };
    }
  }

  return {
    jsonParserSpy,
    rawParserSpy,
    jsonLayerCount,
    rawLayerCount,
    resetCounts: () => {
      jsonParserSpy.mockClear();
      rawParserSpy.mockClear();
    },
  };
}

// Minimal valid 1x1 PNG buffer and base64 payload for positive upload controls
const TINY_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const OVERSIZED_RAW_PNG = Buffer.alloc(2_400_000, 0x41); // > 2.2 MiB (2,306,867 bytes) express.raw limit
const OVERSIZED_JSON_BODY = `{"dataBase64":"${'A'.repeat(5_300_000)}"}`; // > 5 MB express.json limit
const MALFORMED_JSON_BODY = '{"broken": ';

async function sendRawHttpRequest(
  handler: http.RequestListener,
  opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body: Buffer | string;
  },
  diagnostics?: {
    onServerSocketClose?: (info: {
      bytesRead: number;
      hadError: boolean;
      reqComplete: boolean;
      responseFinished: boolean;
    }) => void;
  }
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: { error?: { code?: string; message?: string }; [key: string]: unknown } | null;
  rawBody: string;
}> {
  // When a server finishes an early 403/413 response without reading a multi-MB body,
  // Node.js 22 forces Connection: close and destroys the socket immediately. On Windows
  // Winsock (RFC 1122 §4.2.2.13), closesocket() with unread bytes in the receive buffer
  // emits TCP RST, which can discard the unread 403 response and surface as `read ECONNRESET`.
  // Deferring socket teardown until unread body bytes drain (strictly inside this test
  // harness, after handler execution finishes) yields a graceful TCP FIN without changing
  // production code, parser execution, or suppressing any real client/socket error.
  const drainPromises: Promise<void>[] = [];
  const server = http.createServer((req, res) => {
    const sock = req.socket;
    const origDestroy = sock.destroy.bind(sock);
    let responseFinished = false;
    let draining = false;
    let drainSettled = false;

    res.prependOnceListener('finish', () => {
      responseFinished = true;
    });

    if (diagnostics?.onServerSocketClose) {
      sock.once('close', (hadError) => {
        diagnostics.onServerSocketClose?.({
          bytesRead: sock.bytesRead,
          hadError,
          reqComplete: req.complete,
          responseFinished,
        });
      });
    }

    sock.destroy = ((err?: Error) => {
      if (responseFinished && !req.complete && !req.destroyed && !err && !draining) {
        draining = true;
        let resolveDrain!: () => void;
        drainPromises.push(new Promise<void>((r) => { resolveDrain = r; }));

        const timer = setTimeout(() => {
          finishDrain();
        }, 2_000);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }

        const finishDrain = () => {
          if (drainSettled) return;
          drainSettled = true;
          clearTimeout(timer);
          origDestroy();
        };

        req.resume();
        req.once('end', finishDrain);
        req.once('error', finishDrain);
        sock.once('close', () => {
          if (!drainSettled) {
            drainSettled = true;
            clearTimeout(timer);
          }
          resolveDrain();
        });
        return sock;
      }
      return origDestroy(err);
    }) as typeof sock.destroy;

    handler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral HTTP server address');
  }

  const payload = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, 'utf8');
  const headers: http.OutgoingHttpHeaders = {
    'Content-Length': String(payload.length),
    ...opts.headers,
  };

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let responseReceived = false;

      const req = http.request(
        {
          host: '127.0.0.1',
          port: address.port,
          method: opts.method,
          path: opts.path,
          headers,
          agent: false,
        },
        (res) => {
          responseReceived = true;
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const rawBody = Buffer.concat(chunks).toString('utf8');
            let parsed: { error?: { code?: string; message?: string }; [key: string]: unknown } | null =
              null;
            if (rawBody.trim()) {
              try {
                parsed = JSON.parse(rawBody) as {
                  error?: { code?: string; message?: string };
                  [key: string]: unknown;
                };
              } catch {
                parsed = null;
              }
            }
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: parsed,
              rawBody,
            });
          });
        }
      );

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });

      req.once('close', () => {
        if (!settled && !responseReceived) {
          settled = true;
          reject(
            new Error(
              `HTTP request closed without receiving a response for ${opts.method} ${opts.path}`
            )
          );
        }
      });

      req.end(payload);
    });
  } finally {
    await Promise.all(drainPromises);
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('M-02 Batch 4 — Pre-Body-Parser CSRF, Public Setup/Login Origin & Option A Regression Suite', () => {
  const originalAllowedOrigins = process.env.ALLOWED_ORIGINS;
  const originalAppUrl = process.env.APP_URL;
  const originalCookieSecure = process.env.COOKIE_SECURE;

  let setupStatusSpy: ReturnType<typeof vi.spyOn>;
  let stageSetupAssetSpy: ReturnType<typeof vi.spyOn>;
  let bootstrapSpy: ReturnType<typeof vi.spyOn>;
  let authLoginSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env.ALLOWED_ORIGINS;
    delete process.env.APP_URL;
    delete process.env.COOKIE_SECURE;

    setupStatusSpy = vi.spyOn(SetupService, 'getSetupStatus').mockResolvedValue({
      isSetupRequired: true,
      hasCompany: false,
      hasSuperAdmin: false,
      companyCount: 0,
    } as never);

    stageSetupAssetSpy = vi.spyOn(BrandingAssetService, 'stageSetupAsset').mockResolvedValue({
      id: 'staged-logo-1',
      assetType: 'LOGO',
      fileName: 'logo.png',
      mimeType: 'image/png',
      sizeBytes: TINY_PNG_BUFFER.length,
      url: '/api/setup/branding/assets/staged-logo-1/file',
    } as never);

    bootstrapSpy = vi.spyOn(SetupService, 'bootstrapInitialSetup').mockResolvedValue({
      company: { id: 'comp-1', name: 'Alpha', code: 'ALPHA' },
      superAdmin: { id: 'user-1', email: 'admin@alpha.local', role: 'SUPER_ADMIN' },
    } as never);

    authLoginSpy = vi.spyOn(AuthService, 'login').mockResolvedValue({
      sessionToken: 'mock-session-token',
      response: {
        user: {
          id: 'user-1',
          companyId: 'comp-1',
          email: 'admin@alpha.local',
          fullName: 'Super Admin',
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        company: { id: 'comp-1', name: 'Alpha', code: 'ALPHA' },
      },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAllowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = originalAllowedOrigins;

    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;

    if (originalCookieSecure === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = originalCookieSecure;
  });

  describe('1. Express Middleware Ordering & Direct Parser Instrumentation Integrity', () => {
    it('mounts cookieParser, requireCookieCsrfPreBody, and requirePublicMutationOrigin strictly before all JSON/raw body parsers and apiRouter', () => {
      const app = createApp();
      const stack = getAppStack(app);
      const names = stack.map((layer) => layer.name || '<anonymous>');

      const cookieIdx = names.indexOf('cookieParser');
      const cookieCsrfIdx = names.indexOf('requireCookieCsrfPreBody');
      const publicOriginIdx = names.indexOf('requirePublicMutationOrigin');
      const firstJsonIdx = names.indexOf('jsonParser');
      const firstRawIdx = names.indexOf('rawParser');
      const routerIdx = names.indexOf('router');

      expect(cookieIdx).toBeGreaterThan(-1);
      expect(cookieCsrfIdx).toBeGreaterThan(cookieIdx);
      expect(publicOriginIdx).toBeGreaterThan(cookieCsrfIdx);
      expect(firstJsonIdx).toBeGreaterThan(publicOriginIdx);
      expect(firstRawIdx).toBeGreaterThan(publicOriginIdx);
      expect(routerIdx).toBeGreaterThan(firstJsonIdx);
      expect(routerIdx).toBeGreaterThan(firstRawIdx);

      const parsers = instrumentBodyParsers(app);
      expect(parsers.jsonLayerCount).toBe(4); // 15mb, 5mb, 16kb push, default express.json()
      expect(parsers.rawLayerCount).toBe(1); // 2.2mb express.raw()
    });
  });

  describe('2. Pre-Body-Parser Rejection on POST /api/setup/branding/upload (2.2 MB Raw & 5 MB JSON)', () => {
    it('rejects hostile Origin with >2.2 MB raw PNG BEFORE express.raw runs (403, not 413; 0 parser & service calls)', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      const res = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/setup/branding/upload?assetType=LOGO',
        headers: {
          Host: 'erp.alpha.local',
          Origin: 'https://attacker.example.com',
          'Content-Type': 'image/png',
        },
        body: OVERSIZED_RAW_PNG,
      });

      expect(res.status).toBe(403);
      expect(res.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(setupStatusSpy).not.toHaveBeenCalled();
      expect(stageSetupAssetSpy).not.toHaveBeenCalled();
    });

    it('rejects hostile Origin with malformed JSON and >5 MB JSON BEFORE express.json runs (403, not 400/413; 0 parser calls)', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      const malformedRes = await request(app)
        .post('/api/setup/branding/upload')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'https://attacker.example.com')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);

      expect(malformedRes.status).toBe(403);
      expect(malformedRes.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

      const oversizedJsonRes = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/setup/branding/upload',
        headers: {
          Host: 'erp.alpha.local',
          Origin: 'https://attacker.example.com',
          'Content-Type': 'application/json',
        },
        body: OVERSIZED_JSON_BODY,
      });

      expect(oversizedJsonRes.status).toBe(403);
      expect(oversizedJsonRes.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(setupStatusSpy).not.toHaveBeenCalled();
      expect(stageSetupAssetSpy).not.toHaveBeenCalled();
    });

    it('rejects invalid, blank, null, cross-scheme Origin, hostile Referer, forbidden Sec-Fetch-Site, and forged forwarded headers before body parsing', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      // Invalid/blank/null/cross-scheme Origin must NOT fall back to a valid Referer
      for (const badOrigin of [
        '',
        '   ',
        'null',
        'javascript:alert(1)',
        'https://erp.alpha.local', // cross-scheme on plain HTTP
        'https://attacker.example.com',
      ]) {
        const res = await request(app)
          .post('/api/setup/branding/upload')
          .set('Host', 'erp.alpha.local')
          .set('Origin', badOrigin)
          .set('Referer', 'http://erp.alpha.local/setup')
          .set('Content-Type', 'application/json')
          .send(MALFORMED_JSON_BODY);
        expect(res.status, `Origin "${badOrigin}" must be rejected pre-body`).toBe(403);
        expect(res.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      }

      // Hostile/invalid Referer when Origin is absent
      for (const badReferer of [
        '',
        '   ',
        'null',
        'https://attacker.example.com/setup',
        'https://erp.alpha.local/setup', // cross-scheme on plain HTTP
      ]) {
        const res = await request(app)
          .post('/api/setup/branding/upload')
          .set('Host', 'erp.alpha.local')
          .set('Referer', badReferer)
          .set('Content-Type', 'application/json')
          .send(MALFORMED_JSON_BODY);
        expect(res.status, `Referer "${badReferer}" must be rejected pre-body`).toBe(403);
        expect(res.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      }

      // Sec-Fetch-Site attacks (cross-site unlisted, none, invalid)
      for (const badSfs of ['cross-site', 'none', '', 'unknown-site']) {
        const resNoOrigin = await request(app)
          .post('/api/setup/branding/upload')
          .set('Host', 'erp.alpha.local')
          .set('Sec-Fetch-Site', badSfs)
          .set('Content-Type', 'application/json')
          .send(MALFORMED_JSON_BODY);
        expect(resNoOrigin.status, `Sec-Fetch-Site "${badSfs}" (no Origin) must fail pre-body`).toBe(403);
        expect(resNoOrigin.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

        const resWithHostOrigin = await request(app)
          .post('/api/setup/branding/upload')
          .set('Host', 'erp.alpha.local')
          .set('Origin', 'http://erp.alpha.local')
          .set('Sec-Fetch-Site', badSfs)
          .set('Content-Type', 'application/json')
          .send(MALFORMED_JSON_BODY);
        expect(
          resWithHostOrigin.status,
          `Sec-Fetch-Site "${badSfs}" (unlisted same-host Origin) must fail pre-body`
        ).toBe(403);
        expect(resWithHostOrigin.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      }

      // Forged X-Forwarded-Host must NEVER elevate attacker Origin
      const forgedXfh = await request(app)
        .post('/api/setup/branding/upload')
        .set('Host', 'erp.alpha.local')
        .set('X-Forwarded-Host', 'attacker.example.com')
        .set('X-Forwarded-Proto', 'https')
        .set('Origin', 'https://attacker.example.com')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(forgedXfh.status).toBe(403);
      expect(forgedXfh.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

      // Forged leftmost X-Forwarded-Proto: https, http must NOT elevate plain HTTP to HTTPS
      const forgedXfp = await request(app)
        .post('/api/setup/branding/upload')
        .set('Host', 'erp.alpha.local')
        .set('X-Forwarded-Proto', 'https, http')
        .set('Origin', 'https://erp.alpha.local')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(forgedXfp.status).toBe(403);
      expect(forgedXfp.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(setupStatusSpy).not.toHaveBeenCalled();
      expect(stageSetupAssetSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. Pre-Body-Parser Rejection Across All Other Public Setup & Login Endpoints', () => {
    it('stops hostile Origin, null Origin, hostile Referer, and disallowed Sec-Fetch-Site before JSON parser on login, preview-login, bootstrap, and staged-asset delete', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      const routes: Array<['post' | 'delete', string]> = [
        ['post', '/api/auth/login'],
        ['post', '/api/auth/preview-login'],
        ['post', '/api/setup/bootstrap'],
        ['delete', '/api/setup/branding/assets/staged-logo-1'],
      ];

      for (const [method, url] of routes) {
        const attackCases: Array<Record<string, string>> = [
          { Host: 'erp.alpha.local', Origin: 'https://attacker.example.com' },
          { Host: 'erp.alpha.local', Origin: 'null', Referer: 'http://erp.alpha.local/login' },
          { Host: 'erp.alpha.local', Referer: 'https://attacker.example.com/phish' },
          { Host: 'erp.alpha.local', 'Sec-Fetch-Site': 'cross-site' },
          { Host: 'erp.alpha.local', 'Sec-Fetch-Site': 'none' },
        ];

        for (const headers of attackCases) {
          const req = request(app)[method](url).set(headers).set('Content-Type', 'application/json');
          const res = await req.send(MALFORMED_JSON_BODY);
          expect(res.status, `${method.toUpperCase()} ${url} with ${JSON.stringify(headers)}`).toBe(403);
          expect(res.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
        }
      }

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(bootstrapSpy).not.toHaveBeenCalled();
      expect(authLoginSpy).not.toHaveBeenCalled();
    });
  });

  describe('4. Approved Headless Exception (ONLY When Origin, Referer & Sec-Fetch-Site Are All Absent)', () => {
    it('allows strictly headerless login, bootstrap, and branding upload to enter body parsers and reach controllers', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      // 4a. Headless POST /api/auth/login -> enters jsonParser (malformed JSON -> 400; empty -> 400 VALIDATION_ERROR)
      const loginMalformed = await request(app)
        .post('/api/auth/login')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(loginMalformed.status).toBe(400);
      expect(loginMalformed.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      parsers.resetCounts();
      const loginEmpty = await request(app).post('/api/auth/login').send({});
      expect(loginEmpty.status).toBe(400);
      expect(loginEmpty.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      // 4b. Headless POST /api/setup/bootstrap -> enters jsonParser and reaches SetupController.bootstrap
      parsers.resetCounts();
      const bootstrapMalformed = await request(app)
        .post('/api/setup/bootstrap')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(bootstrapMalformed.status).toBe(400);
      expect(bootstrapMalformed.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      parsers.resetCounts();
      const bootstrapEmpty = await request(app).post('/api/setup/bootstrap').send({});
      expect(bootstrapEmpty.status).toBe(400);
      expect(bootstrapEmpty.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      // 4c. Headless POST /api/setup/branding/upload (raw PNG: >2.2MB -> 413 proves rawParser entered; valid PNG -> 201)
      parsers.resetCounts();
      const uploadOversizedRaw = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/setup/branding/upload?assetType=LOGO',
        headers: {
          'Content-Type': 'image/png',
        },
        body: OVERSIZED_RAW_PNG,
      });
      expect(uploadOversizedRaw.status).toBe(413);
      expect(uploadOversizedRaw.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.rawParserSpy).toHaveBeenCalledTimes(1);

      parsers.resetCounts();
      const uploadValidRaw = await request(app)
        .post('/api/setup/branding/upload?assetType=LOGO')
        .set('Content-Type', 'image/png')
        .send(TINY_PNG_BUFFER);
      expect(uploadValidRaw.status).toBe(201);
      expect(uploadValidRaw.body?.id).toBe('staged-logo-1');
      expect(parsers.rawParserSpy).toHaveBeenCalledTimes(1);
      expect(stageSetupAssetSpy).toHaveBeenCalledTimes(1);

      // 4d. Headless POST /api/setup/branding/upload (JSON: malformed -> 400; valid base64 -> 201)
      parsers.resetCounts();
      const uploadMalformedJson = await request(app)
        .post('/api/setup/branding/upload')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(uploadMalformedJson.status).toBe(400);
      expect(uploadMalformedJson.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      parsers.resetCounts();
      const uploadValidJson = await request(app)
        .post('/api/setup/branding/upload')
        .send({
          assetType: 'LOGO',
          fileName: 'logo.png',
          mimeType: 'image/png',
          dataBase64: TINY_PNG_BUFFER.toString('base64'),
        });
      expect(uploadValidJson.status).toBe(201);
      // Matches both the 5mb /api/setup/branding jsonParser and the global express.json layer
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(2);
      expect(stageSetupAssetSpy).toHaveBeenCalledTimes(2);
    });

    it('rejects requests on login, bootstrap, and branding upload whenever ANY single header (Origin, Referer, or Sec-Fetch-Site) is supplied with an invalid value', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      const endpoints = ['/api/auth/login', '/api/setup/bootstrap', '/api/setup/branding/upload'];
      const singleHeaderViolations: Array<Record<string, string>> = [
        { Origin: '' },
        { Origin: 'null' },
        { Origin: 'https://evil.example.org' },
        { Referer: 'https://evil.example.org/form' },
        { Referer: 'not-a-url' },
        { 'Sec-Fetch-Site': 'cross-site' },
        { 'Sec-Fetch-Site': 'none' },
        { 'Sec-Fetch-Site': 'bogus' },
      ];

      for (const endpoint of endpoints) {
        for (const violation of singleHeaderViolations) {
          const res = await request(app)
            .post(endpoint)
            .set('Host', 'erp.alpha.local')
            .set(violation)
            .set('Content-Type', 'application/json')
            .send(MALFORMED_JSON_BODY);

          expect(res.status, `${endpoint} with ${JSON.stringify(violation)}`).toBe(403);
          expect(res.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
        }
      }

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(authLoginSpy).not.toHaveBeenCalled();
      expect(bootstrapSpy).not.toHaveBeenCalled();
      expect(stageSetupAssetSpy).not.toHaveBeenCalled();
    });
  });

  describe('5. Valid Same-Origin, Allowlisted Split-Origin & Safe GET Requests', () => {
    it('allows valid same-origin (HTTP & trusted proxied HTTPS) and valid Referer fallback to reach parsers and controllers', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      // Same-origin HTTP raw PNG upload -> enters rawParser & reaches SetupController
      const sameOriginHttp = await request(app)
        .post('/api/setup/branding/upload?assetType=LOGO')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('Sec-Fetch-Site', 'same-origin')
        .set('Content-Type', 'image/png')
        .send(TINY_PNG_BUFFER);
      expect(sameOriginHttp.status).toBe(201);
      expect(parsers.rawParserSpy).toHaveBeenCalledTimes(1);

      // Same-origin trusted proxied HTTPS JSON upload -> enters jsonParser & reaches SetupController
      parsers.resetCounts();
      const sameOriginHttps = await request(app)
        .post('/api/setup/branding/upload')
        .set('Host', 'erp.alpha.local')
        .set('X-Forwarded-Proto', 'https')
        .set('Origin', 'https://erp.alpha.local')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({
          assetType: 'LOGO',
          fileName: 'logo.png',
          mimeType: 'image/png',
          dataBase64: TINY_PNG_BUFFER.toString('base64'),
        });
      expect(sameOriginHttps.status).toBe(201);
      // Matches both the 5mb /api/setup/branding jsonParser and the global express.json layer
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(2);

      // Valid same-origin Referer fallback when Origin is absent
      parsers.resetCounts();
      const validRefererLogin = await request(app)
        .post('/api/auth/login')
        .set('Host', 'erp.alpha.local')
        .set('Referer', 'http://erp.alpha.local/login')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({});
      expect(validRefererLogin.status).toBe(400);
      expect(validRefererLogin.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);
    });

    it('allows explicitly allowlisted split-origin setup/login with Sec-Fetch-Site: cross-site and emits H-01 CORS headers, while blocking unlisted origins pre-body', async () => {
      const app = createApp({ allowedOrigins: 'https://ui.alpha.example' });
      const parsers = instrumentBodyParsers(app);

      // Allowlisted split-origin upload -> passes origin guard, enters parser, emits exact H-01 CORS headers
      const splitUpload = await request(app)
        .post('/api/setup/branding/upload?assetType=LOGO')
        .set('Host', 'api.alpha.example')
        .set('Origin', 'https://ui.alpha.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Content-Type', 'image/png')
        .send(TINY_PNG_BUFFER);
      expect(splitUpload.status).toBe(201);
      expect(splitUpload.headers['access-control-allow-origin']).toBe('https://ui.alpha.example');
      expect(splitUpload.headers['access-control-allow-credentials']).toBe('true');
      expect(parsers.rawParserSpy).toHaveBeenCalledTimes(1);

      // Allowlisted split-origin login -> enters jsonParser & reaches AuthController
      parsers.resetCounts();
      const splitLogin = await request(app)
        .post('/api/auth/login')
        .set('Host', 'api.alpha.example')
        .set('Origin', 'https://ui.alpha.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .send({});
      expect(splitLogin.status).toBe(400);
      expect(splitLogin.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(splitLogin.headers['access-control-allow-origin']).toBe('https://ui.alpha.example');
      expect(splitLogin.headers['access-control-allow-credentials']).toBe('true');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      // Unlisted split-origin -> blocked pre-body with 0 parser calls and NO CORS allow headers
      parsers.resetCounts();
      const unlistedSplit = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/setup/branding/upload?assetType=LOGO',
        headers: {
          Host: 'api.alpha.example',
          Origin: 'https://evil.alpha.example',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'image/png',
        },
        body: OVERSIZED_RAW_PNG,
      });
      expect(unlistedSplit.status).toBe(403);
      expect(unlistedSplit.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      expect(unlistedSplit.headers['access-control-allow-origin']).toBeUndefined();
      expect(unlistedSplit.headers['access-control-allow-credentials']).toBeUndefined();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
    });

    it('does not block safe GET /api/setup/branding/assets/:id/file', async () => {
      const app = createApp();
      setupStatusSpy.mockResolvedValueOnce({
        isSetupRequired: false,
        hasCompany: true,
        hasSuperAdmin: true,
        companyCount: 1,
      } as never);

      const getRes = await request(app)
        .get('/api/setup/branding/assets/staged-logo-1/file')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'https://attacker.example.com');

      // Reaches SetupController (returns 409 because setup already completed), NOT 403 CSRF_ORIGIN_MISMATCH
      expect(getRes.status).toBe(409);
      expect(setupStatusSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('6. Interaction Between requireCookieCsrfPreBody and requirePublicMutationOrigin + Option A Enforcement', () => {
    it('enforces Batch 2 fail-closed cookie CSRF and Option A on cookie-bearing setup/login requests without unintended rejection of legitimate cookie-bearing browser requests', async () => {
      const app = createApp({ allowedOrigins: 'https://ui.alpha.example' });
      const parsers = instrumentBodyParsers(app);

      // 6a. Cookie-bearing setup upload with NO Origin/Referer/Sec-Fetch-Site must NOT use headless exception -> 403 CSRF_ORIGIN_MISSING pre-body
      const cookieHeadlessUpload = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/setup/branding/upload?assetType=LOGO',
        headers: {
          Host: 'erp.alpha.local',
          Cookie: 'coreerp_session=existing.session.token',
          'X-Requested-With': 'CoreERP',
          'Content-Type': 'image/png',
        },
        body: OVERSIZED_RAW_PNG,
      });
      expect(cookieHeadlessUpload.status).toBe(403);
      expect(cookieHeadlessUpload.body?.error?.code).toBe('CSRF_ORIGIN_MISSING');

      // 6b. Cookie-bearing login with valid Origin but missing/wrong/duplicate X-Requested-With -> 403 CSRF_HEADER_REQUIRED pre-body
      const cookieLoginMissingXrw = await request(app)
        .post('/api/auth/login')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(cookieLoginMissingXrw.status).toBe(403);
      expect(cookieLoginMissingXrw.body?.error?.code).toBe('CSRF_HEADER_REQUIRED');

      const cookieSetupWrongXrw = await request(app)
        .post('/api/setup/branding/upload')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('X-Requested-With', 'XMLHttpRequest')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(cookieSetupWrongXrw.status).toBe(403);
      expect(cookieSetupWrongXrw.body?.error?.code).toBe('CSRF_HEADER_REQUIRED');

      // 6c. Dual Cookie + Bearer on login without Origin -> cookie precedence -> 403 CSRF_ORIGIN_MISSING pre-body
      const dualAuthLogin = await request(app)
        .post('/api/auth/login')
        .set('Host', 'erp.alpha.local')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .set('Authorization', 'Bearer some-bearer-token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(dualAuthLogin.status).toBe(403);
      expect(dualAuthLogin.body?.error?.code).toBe('CSRF_ORIGIN_MISSING');

      // Confirm zero parser calls across all rejected cookie-bearing requests above
      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();

      // 6d. Legitimate cookie-bearing same-origin browser request (valid Origin + X-Requested-With: CoreERP)
      // passes BOTH requireCookieCsrfPreBody AND requirePublicMutationOrigin without unintended rejection
      const legitCookieSameOriginUpload = await request(app)
        .post('/api/setup/branding/upload?assetType=LOGO')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('Sec-Fetch-Site', 'same-origin')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .set('Content-Type', 'image/png')
        .send(TINY_PNG_BUFFER);
      expect(legitCookieSameOriginUpload.status).toBe(201);
      expect(parsers.rawParserSpy).toHaveBeenCalledTimes(1);

      parsers.resetCounts();
      const legitCookieSameOriginLogin = await request(app)
        .post('/api/auth/login')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('Sec-Fetch-Site', 'same-origin')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .send({});
      expect(legitCookieSameOriginLogin.status).toBe(400);
      expect(legitCookieSameOriginLogin.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      // 6e. Legitimate cookie-bearing allowlisted split-origin request (ALLOWED_ORIGINS + Sec-Fetch-Site: cross-site + X-Requested-With: CoreERP)
      parsers.resetCounts();
      const legitCookieSplitOriginLogin = await request(app)
        .post('/api/auth/login')
        .set('Host', 'api.alpha.example')
        .set('Origin', 'https://ui.alpha.example')
        .set('Sec-Fetch-Site', 'cross-site')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', 'coreerp_session=existing.session.token')
        .send({});
      expect(legitCookieSplitOriginLogin.status).toBe(400);
      expect(legitCookieSplitOriginLogin.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects cookie-authenticated mutations on 15 MB JSON and 2.2 MB raw routes before body parsers run, while allowing valid cookie + Option A requests into parsers', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      // 15 MB JSON route: missing Origin -> 403 CSRF_ORIGIN_MISSING before jsonParser
      const expensesMissingOrigin = await request(app)
        .post('/api/expenses/attachments')
        .set('Host', 'erp.alpha.local')
        .set('Cookie', 'coreerp_session=valid.cookie.token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(expensesMissingOrigin.status).toBe(403);
      expect(expensesMissingOrigin.body?.error?.code).toBe('CSRF_ORIGIN_MISSING');

      // 15 MB JSON route: valid Origin but missing Option A header -> 403 CSRF_HEADER_REQUIRED before jsonParser
      const expensesMissingXrw = await request(app)
        .post('/api/expenses/attachments')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('Cookie', 'coreerp_session=valid.cookie.token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(expensesMissingXrw.status).toBe(403);
      expect(expensesMissingXrw.body?.error?.code).toBe('CSRF_HEADER_REQUIRED');

      // 2.2 MB raw company branding route: hostile Origin -> 403 CSRF_ORIGIN_MISMATCH before rawParser
      const companyRawHostile = await sendRawHttpRequest(app, {
        method: 'POST',
        path: '/api/company/branding/upload',
        headers: {
          Host: 'erp.alpha.local',
          Origin: 'https://attacker.example.com',
          'X-Requested-With': 'CoreERP',
          Cookie: 'coreerp_session=valid.cookie.token',
          'Content-Type': 'image/png',
        },
        body: OVERSIZED_RAW_PNG,
      });
      expect(companyRawHostile.status).toBe(403);
      expect(companyRawHostile.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();

      // Positive control: valid same-origin + Option A header enters jsonParser (malformed JSON -> 400 REQUEST_ERROR)
      const validCookieMalformedJson = await request(app)
        .post('/api/expenses/attachments')
        .set('Host', 'erp.alpha.local')
        .set('Origin', 'http://erp.alpha.local')
        .set('X-Requested-With', 'CoreERP')
        .set('Cookie', 'coreerp_session=valid.cookie.token')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(validCookieMalformedJson.status).toBe(400);
      expect(validCookieMalformedJson.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves early 403 responses on oversized raw uploads while still rejecting when the server closes without responding', async () => {
      // 1. Explicit Connection: close early 403 drains unread bytes before socket close (prevents Winsock RST)
      let closeInfoExplicit: {
        bytesRead: number;
        hadError: boolean;
        reqComplete: boolean;
        responseFinished: boolean;
      } | null = null;
      const earlyRejectRes = await sendRawHttpRequest(
        (_req, res) => {
          res.writeHead(403, {
            'Content-Type': 'application/json',
            Connection: 'close',
          });
          res.end(JSON.stringify({ error: { code: 'CSRF_ORIGIN_MISSING' } }));
        },
        {
          method: 'POST',
          path: '/api/setup/branding/upload?assetType=LOGO',
          headers: { 'Content-Type': 'image/png' },
          body: OVERSIZED_RAW_PNG,
        },
        { onServerSocketClose: (info) => { closeInfoExplicit = info; } }
      );
      expect(earlyRejectRes.status).toBe(403);
      expect(earlyRejectRes.body?.error?.code).toBe('CSRF_ORIGIN_MISSING');
      expect(closeInfoExplicit).toMatchObject({
        hadError: false,
        reqComplete: true,
        responseFinished: true,
      });
      expect(closeInfoExplicit!.bytesRead).toBeGreaterThanOrEqual(OVERSIZED_RAW_PNG.length);

      // 2. Real Express app split-origin unlisted 403 (implicit Node shouldKeepAlive=false) also drains cleanly with 0 parser calls
      const app = createApp({ allowedOrigins: 'https://ui.alpha.example' });
      const parsers = instrumentBodyParsers(app);
      let closeInfoImplicit: {
        bytesRead: number;
        hadError: boolean;
        reqComplete: boolean;
        responseFinished: boolean;
      } | null = null;
      const implicitRejectRes = await sendRawHttpRequest(
        app,
        {
          method: 'POST',
          path: '/api/setup/branding/upload?assetType=LOGO',
          headers: {
            Host: 'api.alpha.example',
            Origin: 'https://evil.alpha.example',
            'Sec-Fetch-Site': 'cross-site',
            'Content-Type': 'image/png',
          },
          body: OVERSIZED_RAW_PNG,
        },
        { onServerSocketClose: (info) => { closeInfoImplicit = info; } }
      );
      expect(implicitRejectRes.status).toBe(403);
      expect(implicitRejectRes.body?.error?.code).toBe('CSRF_ORIGIN_MISMATCH');
      expect(implicitRejectRes.headers['access-control-allow-origin']).toBeUndefined();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
      expect(closeInfoImplicit).toMatchObject({
        hadError: false,
        reqComplete: true,
        responseFinished: true,
      });
      expect(closeInfoImplicit!.bytesRead).toBeGreaterThanOrEqual(OVERSIZED_RAW_PNG.length);

      // 3. Server destroying socket with NO response is NEVER masked and still rejects loudly
      await expect(
        sendRawHttpRequest(
          (req) => {
            req.socket.destroy();
          },
          {
            method: 'POST',
            path: '/api/setup/branding/upload?assetType=LOGO',
            headers: { 'Content-Type': 'image/png' },
            body: OVERSIZED_RAW_PNG,
          }
        )
      ).rejects.toThrow();
    });
  });

  describe('7. Bearer-Only Auth, Biometric Device Auth & H-01 CORS Preflight Non-Regression', () => {
    it('preserves Bearer-only API mutations and biometric device endpoints without cookie CSRF headers', async () => {
      const app = createApp();
      const parsers = instrumentBodyParsers(app);

      // Bearer-only mutation (no cookie, no Origin, no X-Requested-With) enters jsonParser -> 400 REQUEST_ERROR (not 403)
      const bearerRes = await request(app)
        .post('/api/expenses/attachments')
        .set('Authorization', 'Bearer api-token-value')
        .set('Content-Type', 'application/json')
        .send(MALFORMED_JSON_BODY);
      expect(bearerRes.status).toBe(400);
      expect(bearerRes.body?.error?.code).toBe('REQUEST_ERROR');
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);

      // Biometric device endpoint (no cookie, no Origin, no X-Requested-With) enters jsonParser and reaches requireDeviceAuth (401, not 403)
      parsers.resetCounts();
      const deviceRes = await request(app)
        .post('/api/biometric/heartbeat')
        .send({ deviceSerial: 'X2008-001' });
      expect(deviceRes.status).toBe(401);
      expect(parsers.jsonParserSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves H-01 strict CORS preflight OPTIONS behavior on setup branding upload without entering body parsers', async () => {
      const app = createApp({ allowedOrigins: 'https://ui.alpha.example' });
      const parsers = instrumentBodyParsers(app);

      const allowedPreflight = await request(app)
        .options('/api/setup/branding/upload')
        .set('Origin', 'https://ui.alpha.example')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Content-Type, X-Requested-With');
      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers['access-control-allow-origin']).toBe('https://ui.alpha.example');
      expect(allowedPreflight.headers['access-control-allow-credentials']).toBe('true');

      const blockedPreflight = await request(app)
        .options('/api/setup/branding/upload')
        .set('Origin', 'https://evil.alpha.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(blockedPreflight.status).toBe(403);
      expect(blockedPreflight.body?.error?.code).toBe('CORS_ORIGIN_FORBIDDEN');
      expect(blockedPreflight.headers['access-control-allow-origin']).toBeUndefined();
      expect(blockedPreflight.headers['access-control-allow-credentials']).toBeUndefined();

      expect(parsers.jsonParserSpy).not.toHaveBeenCalled();
      expect(parsers.rawParserSpy).not.toHaveBeenCalled();
    });
  });
});
