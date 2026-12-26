/* eslint-disable no-restricted-globals */
// CoreERP Batch 2 — Safe Native Service Worker (Zero API / Zero Tenant Data Caching)

const SW_BUILD_VERSION = '__COREERP_SW_VERSION__';
const CACHE_PREFIX = 'coreerp-static-';
const STATIC_CACHE_NAME = `${CACHE_PREFIX}${SW_BUILD_VERSION === '__COREERP_SW_' + 'VERSION__' ? 'dev' : SW_BUILD_VERSION}`;

const PRECACHE_ASSETS = [
  '/offline.html',
  '/icon.svg',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png',
];

const EXACT_STATIC_PATHS = new Set(PRECACHE_ASSETS);
const HASHED_ASSET_PATH_RE = /^\/assets\/[a-zA-Z0-9._-]+\.(js|css|woff2?|svg|png|webp|ico)$/i;

function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function isApprovedStaticAssetPath(pathname) {
  return EXACT_STATIC_PATHS.has(pathname) || HASHED_ASSET_PATH_RE.test(pathname);
}

function hasDisallowedCacheDirectives(response) {
  if (!response || !response.ok || response.status !== 200) {
    return true;
  }
  if (response.type && response.type !== 'basic' && response.type !== 'default') {
    return true;
  }
  const headers = response.headers;
  if (!headers || typeof headers.get !== 'function') {
    return false;
  }
  if (typeof headers.has === 'function' && headers.has('set-cookie')) {
    return true;
  }
  if (headers.get('set-cookie')) {
    return true;
  }
  const cacheControl = String(headers.get('cache-control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return true;
  }
  const vary = String(headers.get('vary') || '').trim();
  if (vary === '*') {
    return true;
  }
  return false;
}

async function purgeAllCaches() {
  const keys = await caches.keys();
  await Promise.all(keys.map((key) => caches.delete(key)));
  return keys.length;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE_NAME);
      await Promise.all(
        PRECACHE_ASSETS.map(async (assetPath) => {
          try {
            const response = await fetch(new Request(assetPath, { cache: 'reload' }));
            if (!hasDisallowedCacheDirectives(response)) {
              await cache.put(assetPath, response);
            }
          } catch {
            // Do not block worker installation if a single optional icon fetch transiently fails in dev
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== STATIC_CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  const payload = event && event.data && typeof event.data === 'object' ? event.data : null;
  if (!payload || typeof payload.type !== 'string') {
    return;
  }

  if (payload.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }

  if (payload.type === 'PURGE_CACHES') {
    const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
    event.waitUntil(
      (async () => {
        const clearedCount = await purgeAllCaches();
        if (replyPort && typeof replyPort.postMessage === 'function') {
          replyPort.postMessage({ ok: true, clearedCount });
        }
      })()
    );
  }
});

self.addEventListener('fetch', (event) => {
  const request = event && event.request;
  if (!request) {
    return;
  }

  // Never intercept non-GET mutations (POST, PATCH, PUT, DELETE, etc.)
  if (String(request.method || 'GET').toUpperCase() !== 'GET') {
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(request.url);
  } catch {
    return;
  }

  // Never intercept cross-origin requests
  if (parsedUrl.origin !== self.location.origin) {
    return;
  }

  const pathname = parsedUrl.pathname;

  // Strictly never intercept or cache any /api/* requests (auth, payroll, notifications, backups, branding)
  if (isApiPath(pathname)) {
    return;
  }

  // Never serve the service worker script or manifest from stale SW cache
  if (pathname === '/sw.js' || pathname === '/manifest.webmanifest') {
    return;
  }

  // Never intercept or cache requests carrying explicit Authorization headers
  if (request.headers && typeof request.headers.has === 'function' && request.headers.has('authorization')) {
    return;
  }

  // Navigation requests: strictly Network-Only with safe static /offline.html fallback (never store HTML responses)
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch {
          const cachedOffline = await caches.match('/offline.html');
          if (cachedOffline) {
            return cachedOffline;
          }
          return new Response('CoreERP is currently offline. Please reconnect and try again.', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // Only approved static application assets and public icons may use static cache
  if (!isApprovedStaticAssetPath(pathname)) {
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(STATIC_CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) {
        return cached;
      }

      const networkResponse = await fetch(request);
      if (!hasDisallowedCacheDirectives(networkResponse)) {
        await cache.put(request, networkResponse.clone());
      }
      return networkResponse;
    })()
  );
});
