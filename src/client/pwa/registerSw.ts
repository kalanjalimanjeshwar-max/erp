export interface RegisterServiceWorkerOptions {
  swUrl?: string;
  scope?: string;
  onUpdateFound?: (registration: ServiceWorkerRegistration) => void;
}

export function isEmbeddedPreviewIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function canRegisterServiceWorker(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  if (!('serviceWorker' in navigator)) {
    return false;
  }
  // Browsers only support Service Workers in secure contexts (HTTPS or localhost/127.0.0.1).
  if (window.isSecureContext !== true) {
    return false;
  }
  // Avoid interfering with third-party/sandboxed preview iframes
  if (isEmbeddedPreviewIframe()) {
    return false;
  }
  return true;
}

export async function registerServiceWorker(
  options?: RegisterServiceWorkerOptions
): Promise<ServiceWorkerRegistration | null> {
  if (!canRegisterServiceWorker()) {
    return null;
  }

  const swUrl = options?.swUrl ?? '/sw.js';
  const scope = options?.scope ?? '/';
  const hadInitialController = Boolean(navigator.serviceWorker.controller);
  let hasReloadedForUpdate = false;

  const handleControllerChange = () => {
    if (!hadInitialController || hasReloadedForUpdate) {
      return;
    }
    hasReloadedForUpdate = true;
    try {
      window.location.reload();
    } catch {
      // Ignore reload errors in restricted test/browser contexts
    }
  };

  navigator.serviceWorker.addEventListener?.('controllerchange', handleControllerChange);

  try {
    const registration = await navigator.serviceWorker.register(swUrl, {
      scope,
      updateViaCache: 'none',
    });

    registration.addEventListener?.('updatefound', () => {
      options?.onUpdateFound?.(registration);
      const installing = registration.installing;
      if (!installing) {
        return;
      }
      installing.addEventListener?.('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          try {
            installing.postMessage({ type: 'SKIP_WAITING' });
          } catch {
            // Best-effort update activation
          }
        }
      });
    });

    return registration;
  } catch {
    navigator.serviceWorker.removeEventListener?.('controllerchange', handleControllerChange);
    // Fail gracefully in insecure LAN or restricted browser environments
    return null;
  }
}

async function sendPurgeMessageToWorker(worker: ServiceWorker | null | undefined): Promise<void> {
  if (!worker || typeof worker.postMessage !== 'function') {
    return;
  }
  if (typeof MessageChannel === 'undefined') {
    worker.postMessage({ type: 'PURGE_CACHES' });
    return;
  }

  await new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      resolve();
    }, 500);
    channel.port1.onmessage = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      worker.postMessage({ type: 'PURGE_CACHES' }, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Purges all Service Worker & CacheStorage caches during logout or account/company switching.
 * Best-effort and never throws so sign-out cannot be blocked.
 */
export async function purgeServiceWorkerCaches(): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker) {
      const controller = navigator.serviceWorker.controller;
      if (controller) {
        await sendPurgeMessageToWorker(controller);
      } else if (typeof navigator.serviceWorker.getRegistration === 'function') {
        const reg = await navigator.serviceWorker.getRegistration();
        await sendPurgeMessageToWorker(reg?.active);
      }
    }
  } catch {
    // Ignore SW messaging failures during logout
  }

  try {
    if (typeof window !== 'undefined' && 'caches' in window && window.caches) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((key) => window.caches.delete(key)));
    }
  } catch {
    // Ignore CacheStorage cleanup errors in restricted environments
  }
}
