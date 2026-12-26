import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { mountProductionStaticAssets } from '../../server.js';
import { buildContentSecurityPolicy } from '../../src/server/middleware/security-headers.middleware.js';
import {
  canRegisterServiceWorker,
  purgeServiceWorkerCaches,
  registerServiceWorker,
} from '../../src/client/pwa/registerSw.js';

const ROOT = process.cwd();
const PUBLIC_DIR = path.resolve(ROOT, 'public');

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  // PNG 8-byte signature: 89 50 4E 47 0D 0A 1A 0A
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  // IHDR chunk starts at byte 8 (4 len + 4 'IHDR' + 4 width BE + 4 height BE)
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

interface MockResponseInit {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  type?: ResponseType;
}

class SwTestResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly type: ResponseType;
  readonly headers: Headers;
  private readonly bodyText: string;

  constructor(body = '', init: MockResponseInit = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.type = init.type ?? 'basic';
    this.headers = new Headers(init.headers ?? {});
    this.bodyText = body;
  }

  clone(): SwTestResponse {
    const hdrs: Record<string, string> = {};
    this.headers.forEach((v, k) => {
      hdrs[k] = v;
    });
    return new SwTestResponse(this.bodyText, {
      status: this.status,
      headers: hdrs,
      type: this.type,
    });
  }

  async text(): Promise<string> {
    return this.bodyText;
  }
}

class SwTestRequest {
  readonly url: string;
  readonly method: string;
  readonly mode: RequestMode;
  readonly headers: Headers;

  constructor(
    input: string | SwTestRequest,
    init: { method?: string; mode?: RequestMode; headers?: Record<string, string>; cache?: RequestCache } = {}
  ) {
    if (input instanceof SwTestRequest) {
      this.url = input.url;
      this.method = init.method ?? input.method;
      this.mode = init.mode ?? input.mode;
      this.headers = new Headers(init.headers ?? Object.fromEntries(input.headers.entries()));
      return;
    }
    this.url = input.startsWith('/') ? `https://erp.coreerp.test${input}` : input;
    this.method = (init.method ?? 'GET').toUpperCase();
    this.mode = init.mode ?? 'cors';
    this.headers = new Headers(init.headers ?? {});
  }
}

function createServiceWorkerTestHarness(options?: {
  initialCaches?: Record<string, Record<string, SwTestResponse>>;
  fetchImpl?: (req: SwTestRequest) => Promise<SwTestResponse>;
}) {
  const swSource = fs.readFileSync(path.resolve(PUBLIC_DIR, 'sw.js'), 'utf8');
  const listeners = new Map<string, Array<(event: any) => void>>();
  const store = new Map<string, Map<string, SwTestResponse>>();

  if (options?.initialCaches) {
    for (const [cacheName, entries] of Object.entries(options.initialCaches)) {
      const m = new Map<string, SwTestResponse>();
      for (const [k, v] of Object.entries(entries)) {
        m.set(k, v);
      }
      store.set(cacheName, m);
    }
  }

  const openCalls: string[] = [];

  const cacheKey = (reqOrUrl: string | SwTestRequest): string => {
    const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
    try {
      const parsed = new URL(raw, 'https://erp.coreerp.test');
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return raw;
    }
  };

  const cachesApi = {
    async keys(): Promise<string[]> {
      return Array.from(store.keys());
    },
    async delete(name: string): Promise<boolean> {
      return store.delete(name);
    },
    async open(name: string) {
      openCalls.push(name);
      let bucket = store.get(name);
      if (!bucket) {
        bucket = new Map<string, SwTestResponse>();
        store.set(name, bucket);
      }
      return {
        async put(reqOrUrl: string | SwTestRequest, res: SwTestResponse) {
          bucket!.set(cacheKey(reqOrUrl), res);
        },
        async match(reqOrUrl: string | SwTestRequest) {
          return bucket!.get(cacheKey(reqOrUrl));
        },
      };
    },
    async match(reqOrUrl: string | SwTestRequest) {
      const key = cacheKey(reqOrUrl);
      for (const bucket of store.values()) {
        const hit = bucket.get(key);
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const fetchMock = vi.fn(async (req: SwTestRequest | string) => {
    const normalized = req instanceof SwTestRequest ? req : new SwTestRequest(req);
    if (options?.fetchImpl) {
      return options.fetchImpl(normalized);
    }
    return new SwTestResponse(`network:${normalized.url}`, {
      status: 200,
      headers: { 'Content-Type': 'application/javascript' },
    });
  });

  const skipWaitingMock = vi.fn(async () => undefined);
  const claimMock = vi.fn(async () => undefined);

  const selfMock: any = {
    location: { origin: 'https://erp.coreerp.test' },
    skipWaiting: skipWaitingMock,
    clients: { claim: claimMock },
    addEventListener(type: string, cb: (event: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
  };

  const sandbox = {
    self: selfMock,
    caches: cachesApi,
    fetch: fetchMock,
    Request: SwTestRequest,
    Response: SwTestResponse,
    URL,
    Headers,
  };

  vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

  const dispatchLifecycle = async (type: 'install' | 'activate') => {
    const pending: Promise<unknown>[] = [];
    const handlers = listeners.get(type) ?? [];
    for (const handler of handlers) {
      handler({
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
      });
    }
    await Promise.all(pending);
  };

  const dispatchMessage = async (data: unknown) => {
    const pending: Promise<unknown>[] = [];
    const messages: unknown[] = [];
    const port = {
      postMessage(msg: unknown) {
        messages.push(msg);
      },
    };
    const handlers = listeners.get('message') ?? [];
    for (const handler of handlers) {
      handler({
        data,
        ports: [port],
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
      });
    }
    await Promise.all(pending);
    return messages;
  };

  const dispatchFetch = async (
    url: string,
    init: { method?: string; mode?: RequestMode; headers?: Record<string, string> } = {}
  ): Promise<{ responded: boolean; response?: SwTestResponse }> => {
    const req = new SwTestRequest(url, init);
    let responsePromise: Promise<SwTestResponse> | null = null;
    const handlers = listeners.get('fetch') ?? [];
    for (const handler of handlers) {
      handler({
        request: req,
        respondWith(p: Promise<SwTestResponse> | SwTestResponse) {
          responsePromise = Promise.resolve(p);
        },
      });
    }
    if (!responsePromise) {
      return { responded: false };
    }
    return {
      responded: true,
      response: await responsePromise,
    };
  };

  return {
    store,
    openCalls,
    fetchMock,
    skipWaitingMock,
    claimMock,
    dispatchLifecycle,
    dispatchMessage,
    dispatchFetch,
  };
}

describe('Phase 12C — Batch 2 PWA Manifest, Assets, Service Worker, Server & Security', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).window;
    delete (globalThis as any).navigator;
    delete (globalThis as any).MessageChannel;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('1. Manifest & Public PWA Assets', () => {
    it('defines valid neutral manifest.webmanifest with separated any and maskable icons', () => {
      const manifestPath = path.resolve(PUBLIC_DIR, 'manifest.webmanifest');
      expect(fs.existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

      expect(manifest.id).toBe('/');
      expect(manifest.name).toBe('CoreERP Platform');
      expect(manifest.short_name).toBe('CoreERP');
      expect(manifest.short_name.length).toBeLessThanOrEqual(12);
      expect(manifest.start_url).toBe('/');
      expect(manifest.scope).toBe('/');
      expect(manifest.display).toBe('standalone');
      expect(manifest.theme_color).toBe('#0f172a');
      expect(manifest.background_color).toBe('#020617');

      expect(Array.isArray(manifest.icons)).toBe(true);
      expect(manifest.icons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }),
          expect.objectContaining({ src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
          expect.objectContaining({
            src: '/pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          }),
        ])
      );

      for (const icon of manifest.icons) {
        // Must not combine "any maskable" into a single entry
        expect(icon.purpose).not.toContain('any maskable');
        const assetFile = path.resolve(PUBLIC_DIR, String(icon.src).replace(/^\/+/, ''));
        expect(fs.existsSync(assetFile)).toBe(true);
      }
    });

    it('contains valid PNG dimensions for all required PWA & iOS icons', () => {
      expect(readPngDimensions(path.resolve(PUBLIC_DIR, 'pwa-192x192.png'))).toEqual({
        width: 192,
        height: 192,
      });
      expect(readPngDimensions(path.resolve(PUBLIC_DIR, 'pwa-512x512.png'))).toEqual({
        width: 512,
        height: 512,
      });
      expect(readPngDimensions(path.resolve(PUBLIC_DIR, 'pwa-maskable-512x512.png'))).toEqual({
        width: 512,
        height: 512,
      });
      expect(readPngDimensions(path.resolve(PUBLIC_DIR, 'apple-touch-icon.png'))).toEqual({
        width: 180,
        height: 180,
      });
      expect(fs.existsSync(path.resolve(PUBLIC_DIR, 'icon.svg'))).toBe(true);
    });

    it('provides self-contained offline.html with zero external dependencies or inline JS', () => {
      const offlineHtml = fs.readFileSync(path.resolve(PUBLIC_DIR, 'offline.html'), 'utf8');
      expect(offlineHtml).toContain('CoreERP is Offline');
      expect(offlineHtml).not.toMatch(/https?:\/\//i);
      expect(offlineHtml).not.toMatch(/<script/i);
    });

    it('wires manifest and mobile/iOS PWA tags in index.html', () => {
      const indexHtml = fs.readFileSync(path.resolve(ROOT, 'index.html'), 'utf8');
      expect(indexHtml).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
      expect(indexHtml).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
      expect(indexHtml).toContain('<meta name="theme-color" content="#0f172a" />');
      expect(indexHtml).toContain('<meta name="mobile-web-app-capable" content="yes" />');
      expect(indexHtml).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
      expect(indexHtml).toContain('<meta name="apple-mobile-web-app-title" content="CoreERP" />');
    });
  });

  describe('2. Safe Native Service Worker (public/sw.js)', () => {
    it('precaches approved shell assets on install and cleans stale caches on activate', async () => {
      const harness = createServiceWorkerTestHarness({
        initialCaches: {
          'coreerp-static-stale-old': {
            '/assets/old.js': new SwTestResponse('old'),
          },
        },
        fetchImpl: async (req) =>
          new SwTestResponse(`asset:${req.url}`, {
            status: 200,
            headers: { 'Cache-Control': 'public, max-age=3600' },
          }),
      });

      await harness.dispatchLifecycle('install');
      expect(harness.skipWaitingMock).toHaveBeenCalledTimes(1);
      expect(harness.store.has('coreerp-static-dev')).toBe(true);
      expect(harness.store.get('coreerp-static-dev')?.has('/offline.html')).toBe(true);

      await harness.dispatchLifecycle('activate');
      expect(harness.claimMock).toHaveBeenCalledTimes(1);
      expect(harness.store.has('coreerp-static-stale-old')).toBe(false);
      expect(harness.store.has('coreerp-static-dev')).toBe(true);
    });

    it('strictly bypasses all /api/* endpoints including auth, notifications, payroll, employees, and branding', async () => {
      const harness = createServiceWorkerTestHarness();
      const apiEndpoints = [
        '/api/auth/me',
        '/api/notifications',
        '/api/notifications/unread-count',
        '/api/payroll/runs',
        '/api/employees',
        '/api/company/branding/assets/1/file',
      ];

      for (const endpoint of apiEndpoints) {
        const result = await harness.dispatchFetch(endpoint);
        expect(result.responded).toBe(false);
      }
      expect(harness.openCalls).toHaveLength(0);
    });

    it('bypasses mutations (POST/PATCH/PUT/DELETE), cross-origin URLs, Authorization headers, sw.js, and manifest', async () => {
      const harness = createServiceWorkerTestHarness();

      for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
        const res = await harness.dispatchFetch('/assets/index-123.js', { method });
        expect(res.responded).toBe(false);
      }

      const crossOrigin = await harness.dispatchFetch('https://cdn.other-domain.com/assets/app.js');
      expect(crossOrigin.responded).toBe(false);

      const authAsset = await harness.dispatchFetch('/assets/index-123.js', {
        headers: { Authorization: 'Bearer secret-token' },
      });
      expect(authAsset.responded).toBe(false);

      expect((await harness.dispatchFetch('/sw.js')).responded).toBe(false);
      expect((await harness.dispatchFetch('/manifest.webmanifest')).responded).toBe(false);
      expect(harness.openCalls).toHaveLength(0);
    });

    it('caches approved static /assets/* files cleanly and refuses Set-Cookie, private, no-store, or Vary:* responses', async () => {
      const harness = createServiceWorkerTestHarness({
        fetchImpl: async (req) => {
          if (req.url.endsWith('/assets/ok-abc123.js')) {
            return new SwTestResponse('console.log("ok")', {
              status: 200,
              headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
            });
          }
          if (req.url.endsWith('/assets/private-abc.js')) {
            return new SwTestResponse('secret', {
              status: 200,
              headers: { 'Cache-Control': 'private, max-age=60' },
            });
          }
          if (req.url.endsWith('/assets/nostore-abc.js')) {
            return new SwTestResponse('secret', {
              status: 200,
              headers: { 'Cache-Control': 'no-store' },
            });
          }
          if (req.url.endsWith('/assets/cookie-abc.js')) {
            return new SwTestResponse('secret', {
              status: 200,
              headers: { 'Set-Cookie': 'sid=abc; HttpOnly' },
            });
          }
          return new SwTestResponse('secret', {
            status: 200,
            headers: { Vary: '*' },
          });
        },
      });

      // Cacheable static JS asset -> cached and served from cache on repeat
      const first = await harness.dispatchFetch('/assets/ok-abc123.js');
      expect(first.responded).toBe(true);
      expect(await first.response?.text()).toBe('console.log("ok")');
      expect(harness.fetchMock).toHaveBeenCalledTimes(1);

      const second = await harness.dispatchFetch('/assets/ok-abc123.js');
      expect(second.responded).toBe(true);
      expect(await second.response?.text()).toBe('console.log("ok")');
      expect(harness.fetchMock).toHaveBeenCalledTimes(1); // served from cache

      // Disallowed responses must never be stored in CacheStorage
      for (const pathItem of [
        '/assets/private-abc.js',
        '/assets/nostore-abc.js',
        '/assets/cookie-abc.js',
        '/assets/vary-abc.js',
      ]) {
        const res = await harness.dispatchFetch(pathItem);
        expect(res.responded).toBe(true);
        const bucket = harness.store.get('coreerp-static-dev');
        expect(bucket?.has(pathItem)).toBe(false);
      }
    });

    it('uses NetworkOnly for navigation (never caching HTML) and falls back to /offline.html when offline', async () => {
      let offline = false;
      const harness = createServiceWorkerTestHarness({
        initialCaches: {
          'coreerp-static-dev': {
            '/offline.html': new SwTestResponse('<html><body>Offline Fallback</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
          },
        },
        fetchImpl: async (req) => {
          if (offline) {
            throw new Error('Network unreachable');
          }
          return new SwTestResponse(`<html><body>Live App ${req.url}</body></html>`, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        },
      });

      const onlineNav = await harness.dispatchFetch('/dashboard', { mode: 'navigate' });
      expect(onlineNav.responded).toBe(true);
      expect(await onlineNav.response?.text()).toContain('Live App');
      expect(harness.store.get('coreerp-static-dev')?.has('/dashboard')).toBe(false);

      offline = true;
      const offlineNav = await harness.dispatchFetch('/dashboard', { mode: 'navigate' });
      expect(offlineNav.responded).toBe(true);
      expect(await offlineNav.response?.text()).toContain('Offline Fallback');
    });

    it('supports PURGE_CACHES and SKIP_WAITING messages cleanly', async () => {
      const harness = createServiceWorkerTestHarness({
        initialCaches: {
          'coreerp-static-dev': { '/offline.html': new SwTestResponse('offline') },
          'coreerp-static-extra': { '/icon.svg': new SwTestResponse('<svg/>') },
        },
      });

      const replies = await harness.dispatchMessage({ type: 'PURGE_CACHES' });
      expect(replies).toEqual([{ ok: true, clearedCount: 2 }]);
      expect(harness.store.size).toBe(0);

      await harness.dispatchMessage({ type: 'SKIP_WAITING' });
      expect(harness.skipWaitingMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('3. Client SW Registration & Logout Purge Guardrails', () => {
    it('registers /sw.js only in secure non-embedded contexts and handles rejection gracefully', async () => {
      const registerMock = vi.fn(async () => ({
        installing: null,
        active: null,
        addEventListener: vi.fn(),
      }));

      const winObj: any = {
        isSecureContext: true,
        location: { reload: vi.fn() },
        caches: {
          keys: vi.fn(async () => ['coreerp-static-dev']),
          delete: vi.fn(async () => true),
        },
      };
      winObj.self = winObj;
      winObj.top = winObj;

      (globalThis as any).window = winObj;
      (globalThis as any).navigator = {
        serviceWorker: {
          controller: null,
          register: registerMock,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      };

      expect(canRegisterServiceWorker()).toBe(true);
      const reg = await registerServiceWorker();
      expect(reg).not.toBeNull();
      expect(registerMock).toHaveBeenCalledWith('/sw.js', {
        scope: '/',
        updateViaCache: 'none',
      });

      // Insecure HTTP context -> skip
      winObj.isSecureContext = false;
      expect(canRegisterServiceWorker()).toBe(false);
      expect(await registerServiceWorker()).toBeNull();

      // Embedded iframe -> skip
      winObj.isSecureContext = true;
      winObj.top = {};
      expect(canRegisterServiceWorker()).toBe(false);

      // Graceful failure on reject
      winObj.top = winObj;
      registerMock.mockRejectedValueOnce(new Error('SecurityError'));
      expect(await registerServiceWorker()).toBeNull();
    });

    it('purges both active SW worker caches via MessageChannel and window.caches on logout', async () => {
      const postMessageMock = vi.fn((_msg: unknown, ports?: MessagePort[]) => {
        if (ports && ports[0] && typeof (ports[0] as any).onmessage === 'function') {
          (ports[0] as any).onmessage({ data: { ok: true } });
        }
      });

      const cacheDelete = vi.fn(async () => true);
      const winObj: any = {
        isSecureContext: true,
        caches: {
          keys: vi.fn(async () => ['coreerp-static-v1', 'coreerp-static-v2']),
          delete: cacheDelete,
        },
      };
      winObj.self = winObj;
      winObj.top = winObj;

      class MockMessageChannel {
        port1: any = { onmessage: null };
        port2: any;
        constructor() {
          this.port2 = {
            onmessage: null,
          };
          Object.defineProperty(this.port2, 'onmessage', {
            get: () => this.port1.onmessage,
          });
        }
      }

      (globalThis as any).MessageChannel = MockMessageChannel;
      (globalThis as any).window = winObj;
      (globalThis as any).navigator = {
        serviceWorker: {
          controller: {
            postMessage: postMessageMock,
          },
        },
      };

      await purgeServiceWorkerCaches();

      expect(postMessageMock).toHaveBeenCalledTimes(1);
      expect(postMessageMock.mock.calls[0][0]).toEqual({ type: 'PURGE_CACHES' });
      expect(cacheDelete).toHaveBeenCalledWith('coreerp-static-v1');
      expect(cacheDelete).toHaveBeenCalledWith('coreerp-static-v2');
    });

    it('contains zero Notification.requestPermission, Firebase, FCM, Web Push, or SMS code in PWA modules', () => {
      const filesToInspect = [
        path.resolve(PUBLIC_DIR, 'sw.js'),
        path.resolve(ROOT, 'src/client/pwa/registerSw.ts'),
        path.resolve(ROOT, 'src/client/pwa/usePWAInstall.ts'),
        path.resolve(ROOT, 'src/client/pwa/PWAInstallButton.tsx'),
        path.resolve(ROOT, 'src/client/pwa/useOnlineStatus.ts'),
        path.resolve(ROOT, 'src/client/pwa/OfflineIndicator.tsx'),
      ];

      for (const filePath of filesToInspect) {
        const content = fs.readFileSync(filePath, 'utf8');
        expect(content).not.toContain('requestPermission');
        expect(content).not.toMatch(/firebase|fcm|pushmanager|web-push|twilio|vite-plugin-pwa|workbox/i);
      }
    });
  });

  describe('4. Production Server Static Delivery, Headers, CSP & Build Pipeline', () => {
    it('serves /sw.js with no-store & JS MIME, /manifest.webmanifest with manifest MIME, and 404 for missing assets', async () => {
      const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-pwa-dist-'));
      tempDirs.push(tmpDist);

      fs.mkdirSync(path.join(tmpDist, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
      fs.writeFileSync(path.join(tmpDist, 'sw.js'), '// sw build 1');
      fs.writeFileSync(path.join(tmpDist, 'manifest.webmanifest'), '{"name":"CoreERP"}');
      fs.writeFileSync(path.join(tmpDist, 'assets', 'app-123.js'), 'console.log(1);');

      const app = createApp();
      mountProductionStaticAssets(app, tmpDist);

      const swRes = await request(app).get('/sw.js');
      expect(swRes.status).toBe(200);
      expect(swRes.headers['content-type']).toContain('application/javascript');
      expect(swRes.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
      expect(swRes.headers['service-worker-allowed']).toBe('/');
      expect(swRes.headers['x-content-type-options']).toBe('nosniff');

      const manifestRes = await request(app).get('/manifest.webmanifest');
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers['content-type']).toContain('application/manifest+json');

      const assetRes = await request(app).get('/assets/app-123.js');
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers['cache-control']).toContain('immutable');

      // Genuine 404s instead of SPA HTML fallback
      const missingChunk = await request(app).get('/assets/missing-chunk.js');
      expect(missingChunk.status).toBe(404);
      expect(missingChunk.text).not.toContain('<html>');

      const missingFile = await request(app).get('/missing-icon.png');
      expect(missingFile.status).toBe(404);

      fs.rmSync(path.join(tmpDist, 'sw.js'));
      const missingSw = await request(app).get('/sw.js');
      expect(missingSw.status).toBe(404);

      // SPA route still resolves index.html with no-cache
      const spaRoute = await request(app).get('/dashboard');
      expect(spaRoute.status).toBe(200);
      expect(spaRoute.text).toContain('SPA');
      expect(spaRoute.headers['cache-control']).toBe('no-cache');
      expect(spaRoute.headers['content-security-policy-report-only']).toContain("manifest-src 'self'");
    });

    it('includes manifest-src self and worker-src self in CSP policy', () => {
      const csp = buildContentSecurityPolicy({ isProduction: true });
      expect(csp).toContain("manifest-src 'self'");
      expect(csp).toContain("worker-src 'self' blob:");
    });

    it('copies public/ into Dockerfile builder stage and stamps dist/sw.js in build-production.mjs', () => {
      const dockerfile = fs.readFileSync(path.resolve(ROOT, 'Dockerfile'), 'utf8');
      expect(dockerfile).toContain('COPY public ./public/');

      const buildScript = fs.readFileSync(path.resolve(ROOT, 'scripts/build-production.mjs'), 'utf8');
      expect(buildScript).toContain('__COREERP_SW_VERSION__');
      expect(buildScript).toContain('manifest.webmanifest');
      expect(buildScript).toContain('offline.html');
    });
  });
});
