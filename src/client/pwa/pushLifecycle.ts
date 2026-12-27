/**
 * CoreERP Phase 2B — Client Push Subscription Lifecycle Helpers (Non-UI)
 *
 * Best-effort, fail-safe browser subscription cleanup executed on logout and
 * account switching so a shared device never retains the previous user's
 * push subscription. Never requests notification permissions, never renders UI,
 * and never blocks or throws during sign-out or sign-in.
 */

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);

    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

/**
 * Safely reads the active browser PushSubscription without prompting the user.
 */
export async function getActiveBrowserPushSubscription(
  timeoutMs: number = 300
): Promise<PushSubscription | null> {
  try {
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      typeof navigator.serviceWorker?.getRegistration !== 'function'
    ) {
      return null;
    }

    const registration = await withTimeout(
      navigator.serviceWorker.getRegistration(),
      timeoutMs,
      undefined
    );
    if (!registration || !registration.pushManager || typeof registration.pushManager.getSubscription !== 'function') {
      return null;
    }

    return await withTimeout(registration.pushManager.getSubscription(), timeoutMs, null);
  } catch {
    return null;
  }
}

/**
 * Computes canonical lowercase 64-character SHA-256 hex digest of a push endpoint URL
 * using Web Crypto API (matching Phase 2A server-side hashPushEndpoint).
 */
export async function computeBrowserPushEndpointHash(endpoint: string): Promise<string | null> {
  try {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    if (!trimmed) return null;
    if (
      typeof crypto === 'undefined' ||
      !crypto.subtle ||
      typeof crypto.subtle.digest !== 'function' ||
      typeof TextEncoder === 'undefined'
    ) {
      return null;
    }
    const bytes = new TextEncoder().encode(trimmed);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

export interface LogoutPushCleanupResult {
  hadSubscription: boolean;
  endpointHash: string | null;
  unsubscribedLocally: boolean;
}

/**
 * Best-effort logout cleanup:
 * 1. Reads any active browser PushSubscription on this device.
 * 2. Computes its SHA-256 endpointHash and optionally invokes server deactivation
 *    while the session is still authenticated.
 * 3. Unsubscribes the browser PushSubscription locally so the device stops receiving
 *    push messages for the signed-out account.
 */
export async function cleanupCurrentDevicePushOnLogout(
  onServerDeactivate?: (identifier: { endpointHash?: string; endpoint?: string }) => Promise<unknown>
): Promise<LogoutPushCleanupResult> {
  const subscription = await getActiveBrowserPushSubscription();
  if (!subscription || !subscription.endpoint) {
    return { hadSubscription: false, endpointHash: null, unsubscribedLocally: false };
  }

  const endpointHash = await computeBrowserPushEndpointHash(subscription.endpoint);

  if (onServerDeactivate) {
    try {
      await withTimeout(
        onServerDeactivate(
          endpointHash ? { endpointHash } : { endpoint: subscription.endpoint }
        ),
        500,
        null
      );
    } catch {
      // Never block logout on network or server cleanup failure
    }
  }

  let unsubscribedLocally = false;
  try {
    if (typeof subscription.unsubscribe === 'function') {
      unsubscribedLocally = await withTimeout(subscription.unsubscribe(), 400, false);
    }
  } catch {
    unsubscribedLocally = false;
  }

  return {
    hadSubscription: true,
    endpointHash,
    unsubscribedLocally,
  };
}

/**
 * Best-effort account-switch cleanup:
 * Unsubscribes any browser PushSubscription left over from the previous account
 * on a shared device so the old account's push binding is not retained.
 */
export async function cleanupCurrentDevicePushOnAccountSwitch(): Promise<boolean> {
  const subscription = await getActiveBrowserPushSubscription();
  if (!subscription || typeof subscription.unsubscribe !== 'function') {
    return false;
  }

  try {
    return await withTimeout(subscription.unsubscribe(), 400, false);
  } catch {
    return false;
  }
}
