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

// ============================================================================
// CoreERP Phase 2D — Safe Notification Push & Click Handlers
// ============================================================================

const ALLOWED_NOTIFICATION_TABS = new Set([
  'dashboard',
  'users',
  'users-create',
  'company',
  'backups',
  'permissions',
  'customers',
  'quotations',
  'invoices',
  'receipts',
  'payments',
  'employees',
  'departments',
  'my-profile',
  'self-service',
  'attendance',
  'biometric',
  'leave',
  'payroll',
  'expenses',
  'coa',
  'contra',
  'journals',
  'reports',
  'audit',
  'health',
  'modules',
]);

const BIOMETRIC_PUSH_TYPES = new Set(['BIOMETRIC_CHECK_IN', 'BIOMETRIC_CHECK_OUT']);

function sanitizeNotificationText(value, maxLength, fallback) {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return fallback;
  }
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

function sanitizeNotificationTag(value) {
  if (typeof value !== 'string') {
    return 'coreerp-notification';
  }
  const cleaned = value.trim().replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 128);
  return cleaned || 'coreerp-notification';
}

function sanitizeOpaqueNotificationId(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned || null;
}

function resolveSafeNotificationTarget(rawUrl, payloadType) {
  const defaultTab = BIOMETRIC_PUSH_TYPES.has(payloadType) ? 'attendance' : 'dashboard';
  const fallbackTarget = { tab: defaultTab, hashUrl: `/#/${defaultTab}` };

  if (typeof rawUrl !== 'string') {
    return fallbackTarget;
  }

  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.includes('://')
  ) {
    return fallbackTarget;
  }

  let parsed;
  try {
    parsed = new URL(trimmed, self.location.origin);
  } catch {
    return fallbackTarget;
  }

  // Strictly enforce current CoreERP origin — never allow external navigation
  if (parsed.origin !== self.location.origin) {
    return fallbackTarget;
  }

  // Never navigate a browser window to an API endpoint
  if (isApiPath(parsed.pathname)) {
    return fallbackTarget;
  }

  let candidateSegment = '';
  if (parsed.pathname === '/' && parsed.hash) {
    candidateSegment = parsed.hash.replace(/^#\/?/, '').split(/[/?#]/)[0].toLowerCase();
  } else {
    candidateSegment = parsed.pathname.slice(1).split(/[/?#]/)[0].toLowerCase();
  }

  if (!ALLOWED_NOTIFICATION_TABS.has(candidateSegment)) {
    return fallbackTarget;
  }

  return {
    tab: candidateSegment,
    hashUrl: `/#/${candidateSegment}`,
  };
}

function parseSafePushPayload(event) {
  let raw = null;
  if (event && event.data) {
    try {
      if (typeof event.data.json === 'function') {
        raw = event.data.json();
      } else if (typeof event.data.text === 'function') {
        raw = JSON.parse(event.data.text());
      }
    } catch {
      raw = null;
    }
  }

  const payload = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const payloadType = typeof payload.type === 'string' ? payload.type.trim() : '';

  let title;
  if (payloadType === 'BIOMETRIC_CHECK_IN') {
    title = 'Check-in';
  } else if (payloadType === 'BIOMETRIC_CHECK_OUT') {
    title = 'Check-out';
  } else {
    title = sanitizeNotificationText(payload.title, 80, 'CoreERP Notification');
  }

  const body = sanitizeNotificationText(
    payload.body,
    240,
    'New attendance update recorded.'
  );
  const tag = sanitizeNotificationTag(payload.tag);
  const target = resolveSafeNotificationTarget(payload.url, payloadType);
  const notificationId = sanitizeOpaqueNotificationId(payload.notificationId);

  return {
    title,
    body,
    tag,
    target,
    notificationId,
  };
}

self.addEventListener('push', (event) => {
  if (!self.registration || typeof self.registration.showNotification !== 'function') {
    return;
  }

  const parsed = parseSafePushPayload(event);

  event.waitUntil(
    self.registration.showNotification(parsed.title, {
      body: parsed.body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: parsed.tag,
      renotify: false,
      data: {
        url: parsed.target.hashUrl,
        tab: parsed.target.tab,
        ...(parsed.notificationId ? { notificationId: parsed.notificationId } : {}),
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  const notification = event && event.notification;
  if (notification && typeof notification.close === 'function') {
    notification.close();
  }

  const notifData =
    notification && notification.data && typeof notification.data === 'object'
      ? notification.data
      : {};
  const target = resolveSafeNotificationTarget(
    typeof notifData.url === 'string'
      ? notifData.url
      : typeof notifData.tab === 'string'
        ? `/${notifData.tab}`
        : null,
    ''
  );
  const notificationId = sanitizeOpaqueNotificationId(notifData.notificationId);
  const targetHref = new URL(target.hashUrl, self.location.origin).href;

  if (!self.clients || typeof self.clients.matchAll !== 'function') {
    return;
  }

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      const sameOriginClients = windowClients.filter((client) => {
        if (!client || typeof client.url !== 'string') {
          return false;
        }
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      if (sameOriginClients.length > 0) {
        const preferred =
          sameOriginClients.find((c) => c.focused || c.visibilityState === 'visible') ||
          sameOriginClients[0];

        let clientPath = '/';
        try {
          clientPath = new URL(preferred.url).pathname;
        } catch {
          clientPath = '/';
        }

        if (clientPath === '/offline.html' && typeof preferred.navigate === 'function') {
          await preferred.navigate(targetHref);
        } else if (typeof preferred.postMessage === 'function') {
          preferred.postMessage({
            type: 'COREERP_NOTIFICATION_CLICK',
            tab: target.tab,
            url: target.hashUrl,
            ...(notificationId ? { notificationId } : {}),
          });
        } else if (typeof preferred.navigate === 'function') {
          await preferred.navigate(targetHref);
        }

        if (typeof preferred.focus === 'function') {
          await preferred.focus();
        }
        return;
      }

      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetHref);
      }
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  if (!self.clients || typeof self.clients.matchAll !== 'function') {
    return;
  }

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (!client || typeof client.url !== 'string' || typeof client.postMessage !== 'function') {
          continue;
        }
        try {
          if (new URL(client.url).origin !== self.location.origin) {
            continue;
          }
          client.postMessage({
            type: 'COREERP_PUSH_SUBSCRIPTION_CHANGED',
            hasNewSubscription: Boolean(event && event.newSubscription),
          });
        } catch {
          // Ignore malformed client URLs or transient messaging errors
        }
      }
    })()
  );
});

