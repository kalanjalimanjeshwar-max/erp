/**
 * CoreERP Phase 2D — Client Web Push Registration & Management Module
 *
 * Security & Lifecycle Guarantees:
 * - Never calls Notification.requestPermission() automatically on load, login, or status checks.
 * - Never stores VAPID private keys, endpoint URLs, or subscription secrets in localStorage,
 *   sessionStorage, or IndexedDB.
 * - Reuses Phase 2B pushLifecycle.ts helpers and Phase 2B CSRF-protected API endpoints.
 * - Accurately detects iOS/iPadOS Home Screen (standalone) PWA requirement vs Android/Desktop.
 * - Serializes concurrent enable/disable clicks to prevent duplicate subscriptions.
 */

import { api, ApiError } from '../services/api.ts';
import type {
  DeleteAllPushSubscriptionsResponse,
  DeletePushSubscriptionResponse,
  PushClientConfigResponse,
  PushSubscriptionSummaryResponse,
  RegisterPushSubscriptionRequest,
  SendTestPushResponse,
} from '../../shared/types.ts';
import {
  computeBrowserPushEndpointHash,
  getActiveBrowserPushSubscription,
} from './pushLifecycle.ts';
import {
  isEmbeddedPreviewIframe,
  registerServiceWorker,
} from './registerSw.ts';

export type WebPushPermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

export type WebPushUnsupportedReason =
  | 'INSECURE_CONTEXT'
  | 'EMBEDDED_IFRAME'
  | 'IOS_REQUIRES_HOME_SCREEN'
  | 'IOS_VERSION_UNSUPPORTED'
  | 'UNSUPPORTED_BROWSER';

export interface WebPushSupportInfo {
  supported: boolean;
  reason?: WebPushUnsupportedReason;
  guidanceMessage?: string;
  permission: WebPushPermissionState;
  isIOS: boolean;
  isAndroid: boolean;
  isStandalone: boolean;
  isSecureContext: boolean;
  isEmbeddedIframe: boolean;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
}

export interface WebPushStatusSnapshot {
  support: WebPushSupportInfo;
  serverEnabled: boolean;
  vapidConfigured: boolean;
  testPushEnabled: boolean;
  maxSubscriptionsPerUser: number;
  permission: WebPushPermissionState;
  isSubscribedOnThisDevice: boolean;
  endpointHash: string | null;
  configError?: string;
}

export type WebPushActionStatus =
  | 'ENABLED'
  | 'REUSED_EXISTING'
  | 'DISABLED_DEVICE'
  | 'DISABLED_ALL'
  | 'TEST_SENT'
  | 'UNSUPPORTED'
  | 'SERVER_DISABLED'
  | 'PERMISSION_DENIED'
  | 'PERMISSION_DISMISSED'
  | 'ERROR';

export interface WebPushActionResult {
  ok: boolean;
  status: WebPushActionStatus;
  message: string;
  deactivatedCount?: number;
  endpointHash?: string | null;
}

export interface WebPushClientDeps {
  getPushConfig?: () => Promise<PushClientConfigResponse>;
  registerPushSubscription?: (
    data: RegisterPushSubscriptionRequest
  ) => Promise<PushSubscriptionSummaryResponse>;
  deletePushSubscription?: (identifier: {
    endpointHash?: string;
    endpoint?: string;
  }) => Promise<DeletePushSubscriptionResponse>;
  deleteAllPushSubscriptions?: () => Promise<DeleteAllPushSubscriptionsResponse>;
  sendTestPush?: () => Promise<SendTestPushResponse>;
  registerSw?: () => Promise<ServiceWorkerRegistration | null>;
  getActiveSubscription?: () => Promise<PushSubscription | null>;
  computeEndpointHash?: (endpoint: string) => Promise<string | null>;
  swReadyTimeoutMs?: number;
}

const DEFAULT_SW_READY_TIMEOUT_MS = 4000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

let inFlightPushAction: Promise<WebPushActionResult> | null = null;

export function resetWebPushInFlightLockForTesting(): void {
  inFlightPushAction = null;
}

function detectStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const mediaMatch =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(display-mode: standalone)').matches
      : false;
  const iosStandalone =
    (window.navigator as unknown as { standalone?: boolean })?.standalone === true;
  return Boolean(mediaMatch || iosStandalone);
}

function detectIOSPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) {
    return true;
  }
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

function detectAndroidPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

function readNotificationPermission(): WebPushPermissionState {
  if (typeof window === 'undefined' || !('Notification' in window) || !window.Notification) {
    return 'unsupported';
  }
  const perm = window.Notification.permission;
  if (perm === 'granted' || perm === 'denied' || perm === 'default') {
    return perm;
  }
  return 'unsupported';
}

/**
 * Detects browser, OS, standalone PWA, and security-context support for Web Push.
 * Pure read-only check; never triggers any permission prompt.
 */
export function detectWebPushSupport(): WebPushSupportInfo {
  const isSecureContext = typeof window !== 'undefined' && window.isSecureContext === true;
  const isEmbedded = isEmbeddedPreviewIframe();
  const isIOS = detectIOSPlatform();
  const isAndroid = detectAndroidPlatform();
  const isStandalone = detectStandaloneMode();
  const hasServiceWorker =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    Boolean(navigator.serviceWorker);
  const hasPushManager = typeof window !== 'undefined' && 'PushManager' in window;
  const hasNotification =
    typeof window !== 'undefined' && 'Notification' in window && Boolean(window.Notification);
  const permission = hasNotification ? readNotificationPermission() : 'unsupported';

  const base: Omit<WebPushSupportInfo, 'supported' | 'reason' | 'guidanceMessage'> = {
    permission,
    isIOS,
    isAndroid,
    isStandalone,
    isSecureContext,
    isEmbeddedIframe: isEmbedded,
    hasServiceWorker,
    hasPushManager,
    hasNotification,
  };

  if (isEmbedded) {
    return {
      ...base,
      supported: false,
      reason: 'EMBEDDED_IFRAME',
      guidanceMessage:
        'Open CoreERP directly in its own browser tab or installed app window to manage push notifications.',
    };
  }

  if (!isSecureContext) {
    return {
      ...base,
      supported: false,
      reason: 'INSECURE_CONTEXT',
      guidanceMessage:
        'Web Push notifications require a secure HTTPS connection.',
    };
  }

  // On iOS/iPadOS, Safari only supports Web Push when launched from the Home Screen (iOS 16.4+).
  // Never falsely report push as supported inside a normal iOS Safari browser tab.
  if (isIOS && !isStandalone) {
    return {
      ...base,
      supported: false,
      reason: 'IOS_REQUIRES_HOME_SCREEN',
      guidanceMessage:
        'On iPhone and iPad (iOS 16.4+), tap Share → Add to Home Screen in Safari, then open CoreERP from your Home Screen to enable push notifications.',
    };
  }

  if (!hasServiceWorker || !hasPushManager || !hasNotification) {
    if (isIOS && isStandalone) {
      return {
        ...base,
        supported: false,
        reason: 'IOS_VERSION_UNSUPPORTED',
        guidanceMessage:
          'This iOS/iPadOS version does not support Web Push notifications. Update to iOS/iPadOS 16.4 or later to enable Home Screen push alerts.',
      };
    }

    return {
      ...base,
      supported: false,
      reason: 'UNSUPPORTED_BROWSER',
      guidanceMessage:
        'This browser does not support Web Push notifications. Use Chrome, Edge, Firefox, or an installed iOS 16.4+ Home Screen app.',
    };
  }

  return {
    ...base,
    supported: true,
  };
}

/**
 * Produces concise, non-sensitive device & platform metadata for server subscription labeling.
 */
export function detectClientPushMetadata(): { platform: string; deviceLabel: string } {
  const isIOS = detectIOSPlatform();
  const isAndroid = detectAndroidPlatform();
  const isStandalone = detectStandaloneMode();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';

  const isEdge = /edg(a|ios|e)?\//i.test(ua);
  const isFirefox = /firefox|fxios/i.test(ua);
  const isChrome = /chrome|crios/i.test(ua) && !isEdge;
  const isSafari = /safari/i.test(ua) && !isChrome && !isEdge && !isFirefox;

  const browserName = isEdge
    ? 'Edge'
    : isFirefox
      ? 'Firefox'
      : isChrome
        ? 'Chrome'
        : isSafari
          ? 'Safari'
          : 'Browser';

  if (isIOS) {
    const isIpad = /ipad/i.test(ua) || (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel');
    return {
      platform: isStandalone ? 'ios-pwa' : 'ios-web',
      deviceLabel: `${isIpad ? 'iPad' : 'iPhone'} ${isStandalone ? 'Home Screen App' : browserName}`.slice(0, 80),
    };
  }

  if (isAndroid) {
    return {
      platform: isStandalone ? 'android-pwa' : 'android-web',
      deviceLabel: `Android ${browserName}${isStandalone ? ' App' : ''}`.slice(0, 80),
    };
  }

  return {
    platform: isStandalone ? 'desktop-pwa' : 'desktop-web',
    deviceLabel: `Desktop ${browserName}${isStandalone ? ' App' : ''}`.slice(0, 80),
  };
}

/**
 * Converts a URL-safe Base64 VAPID public key string into a Uint8Array suitable for
 * PushManager.subscribe({ applicationServerKey }).
 * Validates that the decoded key is a 65-byte uncompressed P-256 public key (0x04 prefix).
 */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  if (typeof base64Url !== 'string') {
    throw new Error('VAPID public key is missing.');
  }
  const trimmed = base64Url.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    throw new Error('VAPID public key is not valid base64url.');
  }

  const padding = '='.repeat((4 - (trimmed.length % 4)) % 4);
  const base64 = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/');

  let binary: string;
  if (typeof atob === 'function') {
    binary = atob(base64);
  } else {
    binary = Buffer.from(base64, 'base64').toString('binary');
  }

  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error('VAPID public key must be a 65-byte uncompressed P-256 public key.');
  }

  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function uint8ArraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function subscriptionsUseSameApplicationServerKey(
  subscription: PushSubscription,
  expectedVapidBytes: Uint8Array
): boolean {
  const existingKey = subscription?.options?.applicationServerKey;
  if (!existingKey) {
    return false;
  }
  const existingBytes =
    existingKey instanceof Uint8Array
      ? existingKey
      : ArrayBuffer.isView(existingKey)
        ? new Uint8Array(existingKey.buffer, existingKey.byteOffset, existingKey.byteLength)
        : existingKey instanceof ArrayBuffer
          ? new Uint8Array(existingKey)
          : null;
  if (!existingBytes) {
    return false;
  }
  return uint8ArraysEqual(existingBytes, expectedVapidBytes);
}

export function extractPushSubscriptionKeys(
  subscription: PushSubscription
): { p256dh: string; auth: string } | null {
  try {
    if (typeof subscription.toJSON === 'function') {
      const json = subscription.toJSON();
      const p256dh = json?.keys?.p256dh?.trim();
      const auth = json?.keys?.auth?.trim();
      if (p256dh && auth) {
        return { p256dh, auth };
      }
    }
  } catch {
    // Fall through to getKey()
  }

  try {
    if (typeof subscription.getKey === 'function') {
      const p256dhBuf = subscription.getKey('p256dh');
      const authBuf = subscription.getKey('auth');
      if (p256dhBuf && authBuf) {
        return {
          p256dh: bytesToBase64Url(new Uint8Array(p256dhBuf)),
          auth: bytesToBase64Url(new Uint8Array(authBuf)),
        };
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function resolveReadyServiceWorkerRegistration(
  deps?: WebPushClientDeps
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
    return null;
  }

  let registration: ServiceWorkerRegistration | null | undefined = null;
  if (typeof navigator.serviceWorker.getRegistration === 'function') {
    try {
      registration = await navigator.serviceWorker.getRegistration('/');
    } catch {
      registration = null;
    }
  }

  if (!registration) {
    const registerFn = deps?.registerSw ?? (() => registerServiceWorker({ swUrl: '/sw.js', scope: '/' }));
    registration = await registerFn();
  }

  if (!registration) {
    return null;
  }

  // If the worker is already active, return immediately; otherwise wait bounded time for ready
  if (registration.active && registration.pushManager) {
    return registration;
  }

  const readyPromise = navigator.serviceWorker.ready;
  if (readyPromise && typeof readyPromise.then === 'function') {
    const timeoutMs = deps?.swReadyTimeoutMs ?? DEFAULT_SW_READY_TIMEOUT_MS;
    const readyReg = await new Promise<ServiceWorkerRegistration | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(registration || null);
        }
      }, timeoutMs);

      readyPromise
        .then((reg) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(reg || registration || null);
          }
        })
        .catch(() => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(registration || null);
          }
        });
    });
    return readyReg;
  }

  return registration;
}

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) {
    return err.message;
  }
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  return fallback;
}

/**
 * Read-only status query combining browser capability, server VAPID config,
 * current Notification.permission, and whether this browser has an active subscription.
 * NEVER requests Notification permission.
 */
export async function getWebPushStatus(
  deps?: WebPushClientDeps
): Promise<WebPushStatusSnapshot> {
  const support = detectWebPushSupport();
  const getConfig = deps?.getPushConfig ?? (() => api.getPushConfig());
  const getActiveSub = deps?.getActiveSubscription ?? (() => getActiveBrowserPushSubscription());
  const computeHash = deps?.computeEndpointHash ?? computeBrowserPushEndpointHash;

  let serverEnabled = false;
  let vapidConfigured = false;
  let testPushEnabled = false;
  let maxSubscriptionsPerUser = 0;
  let configError: string | undefined;

  try {
    const config = await getConfig();
    serverEnabled = Boolean(config?.enabled);
    vapidConfigured = Boolean(config?.enabled && config?.vapidPublicKey);
    testPushEnabled = Boolean(config?.enabled && config?.testPushEnabled);
    maxSubscriptionsPerUser = typeof config?.maxSubscriptionsPerUser === 'number'
      ? config.maxSubscriptionsPerUser
      : 0;
  } catch (err: unknown) {
    configError = formatErrorMessage(err, 'Unable to load push notification configuration.');
  }

  let isSubscribedOnThisDevice = false;
  let endpointHash: string | null = null;

  if (support.supported && support.permission === 'granted') {
    const activeSub = await getActiveSub();
    if (activeSub && activeSub.endpoint) {
      isSubscribedOnThisDevice = true;
      endpointHash = await computeHash(activeSub.endpoint);
    }
  }

  return {
    support,
    serverEnabled,
    vapidConfigured,
    testPushEnabled,
    maxSubscriptionsPerUser,
    permission: support.permission,
    isSubscribedOnThisDevice,
    endpointHash,
    ...(configError ? { configError } : {}),
  };
}

/**
 * Explicit user-action opt-in flow for Web Push on this device.
 * Must ONLY be invoked from an explicit user gesture (e.g. clicking "Enable Push Notifications").
 */
export async function enableWebPushForCurrentDevice(
  deps?: WebPushClientDeps
): Promise<WebPushActionResult> {
  if (inFlightPushAction) {
    return inFlightPushAction;
  }

  const run = async (): Promise<WebPushActionResult> => {
    const support = detectWebPushSupport();
    if (!support.supported) {
      return {
        ok: false,
        status: 'UNSUPPORTED',
        message:
          support.guidanceMessage ||
          'Web Push notifications are not supported on this device or browser.',
      };
    }

    // Never repeatedly prompt if the user already blocked notifications
    if (support.permission === 'denied') {
      return {
        ok: false,
        status: 'PERMISSION_DENIED',
        message:
          'Notifications are blocked for this site. Please allow notifications in your browser or device settings and try again.',
      };
    }

    const getConfig = deps?.getPushConfig ?? (() => api.getPushConfig());
    const registerOnServer =
      deps?.registerPushSubscription ?? ((payload) => api.registerPushSubscription(payload));
    const computeHash = deps?.computeEndpointHash ?? computeBrowserPushEndpointHash;

    // 1. Fetch public VAPID configuration from the server
    let config: PushClientConfigResponse;
    try {
      config = await getConfig();
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(err, 'Failed to load Web Push configuration from server.'),
      };
    }

    if (!config.enabled || !config.vapidPublicKey) {
      return {
        ok: false,
        status: 'SERVER_DISABLED',
        message: 'Push notifications are currently disabled by your server administrator.',
      };
    }

    let applicationServerKey: Uint8Array<ArrayBuffer>;
    try {
      applicationServerKey = urlBase64ToUint8Array(config.vapidPublicKey);
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(err, 'Invalid server VAPID public key configuration.'),
      };
    }

    // 2. Request permission ONLY when still 'default' and initiated by explicit user click
    let finalPermission: NotificationPermission = window.Notification.permission;
    if (finalPermission === 'default') {
      try {
        finalPermission = await window.Notification.requestPermission();
      } catch {
        return {
          ok: false,
          status: 'ERROR',
          message: 'Unable to request notification permission in this browser.',
        };
      }
    }

    if (finalPermission === 'denied') {
      return {
        ok: false,
        status: 'PERMISSION_DENIED',
        message:
          'Notification permission was denied. Enable notifications in your browser or site settings to receive push alerts.',
      };
    }

    if (finalPermission !== 'granted') {
      return {
        ok: false,
        status: 'PERMISSION_DISMISSED',
        message: 'Notification permission prompt was dismissed. Click Enable whenever you are ready.',
      };
    }

    // 3. Reuse or register Service Worker
    const registration = await resolveReadyServiceWorkerRegistration(deps);
    if (!registration || !registration.pushManager) {
      return {
        ok: false,
        status: 'ERROR',
        message: 'Service Worker could not be activated on this browser. Please refresh and try again.',
      };
    }

    // 4. Reuse existing matching subscription or safely renew/create one
    let subscription: PushSubscription | null = null;
    let reusedExisting = false;
    let createdNewLocalSubscription = false;

    try {
      const existing = await registration.pushManager.getSubscription();
      if (existing) {
        const existingKeys = extractPushSubscriptionKeys(existing);
        const sameKey = subscriptionsUseSameApplicationServerKey(existing, applicationServerKey);
        if (existingKeys && sameKey) {
          subscription = existing;
          reusedExisting = true;
        } else {
          // Stale or mismatched VAPID key: safely unsubscribe before renewing
          try {
            await existing.unsubscribe();
          } catch {
            // Proceed to subscribe attempt
          }
        }
      }

      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey,
        });
        createdNewLocalSubscription = true;
      }
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(
          err,
          'Could not create a browser push subscription. Please check browser notification settings.'
        ),
      };
    }

    const keys = extractPushSubscriptionKeys(subscription);
    if (!subscription.endpoint || !keys) {
      if (createdNewLocalSubscription) {
        try {
          await subscription.unsubscribe();
        } catch {
          // Best-effort rollback
        }
      }
      return {
        ok: false,
        status: 'ERROR',
        message: 'Browser returned an incomplete push subscription without encryption keys.',
      };
    }

    // 5. Register with CoreERP backend (CSRF-protected, tenant-scoped)
    const metadata = detectClientPushMetadata();
    try {
      const summary = await registerOnServer({
        endpoint: subscription.endpoint,
        expirationTime:
          typeof subscription.expirationTime === 'number' ? subscription.expirationTime : null,
        keys,
        deviceLabel: metadata.deviceLabel,
        platform: metadata.platform,
      });

      const endpointHash = summary?.endpointHash || (await computeHash(subscription.endpoint));

      return {
        ok: true,
        status: reusedExisting ? 'REUSED_EXISTING' : 'ENABLED',
        message: reusedExisting
          ? 'Push notifications are active on this device.'
          : 'Push notifications enabled for this device.',
        endpointHash,
      };
    } catch (err: unknown) {
      // Roll back newly created browser subscription so UI and server stay consistent
      if (createdNewLocalSubscription) {
        try {
          await subscription.unsubscribe();
        } catch {
          // Ignore rollback failure
        }
      }
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(err, 'Failed to register push subscription with CoreERP.'),
      };
    }
  };

  inFlightPushAction = run().finally(() => {
    inFlightPushAction = null;
  });

  return inFlightPushAction;
}

/**
 * Disables Web Push on ONLY the current browser/device without affecting the user's other devices.
 */
export async function disableWebPushForCurrentDevice(
  deps?: WebPushClientDeps
): Promise<WebPushActionResult> {
  if (inFlightPushAction) {
    return inFlightPushAction;
  }

  const run = async (): Promise<WebPushActionResult> => {
    const getActiveSub = deps?.getActiveSubscription ?? (() => getActiveBrowserPushSubscription());
    const computeHash = deps?.computeEndpointHash ?? computeBrowserPushEndpointHash;
    const deleteOnServer =
      deps?.deletePushSubscription ?? ((id) => api.deletePushSubscription(id));

    const subscription = await getActiveSub();
    if (!subscription || !subscription.endpoint) {
      return {
        ok: true,
        status: 'DISABLED_DEVICE',
        message: 'Push notifications are already disabled on this device.',
      };
    }

    const endpointHash = await computeHash(subscription.endpoint);

    try {
      await deleteOnServer(endpointHash ? { endpointHash } : { endpoint: subscription.endpoint });
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(
          err,
          'Could not disable push notifications on the server. Please try again.'
        ),
      };
    }

    try {
      if (typeof subscription.unsubscribe === 'function') {
        await subscription.unsubscribe();
      }
    } catch {
      // Server subscription is already deactivated; local unsubscribe error is non-fatal
    }

    return {
      ok: true,
      status: 'DISABLED_DEVICE',
      message: 'Push notifications disabled on this device. Your other devices remain unchanged.',
      endpointHash,
    };
  };

  inFlightPushAction = run().finally(() => {
    inFlightPushAction = null;
  });

  return inFlightPushAction;
}

/**
 * Disables Web Push across ALL devices for the currently authenticated user in the current company.
 */
export async function disableWebPushForAllDevices(
  deps?: WebPushClientDeps
): Promise<WebPushActionResult> {
  if (inFlightPushAction) {
    return inFlightPushAction;
  }

  const run = async (): Promise<WebPushActionResult> => {
    const getActiveSub = deps?.getActiveSubscription ?? (() => getActiveBrowserPushSubscription());
    const deleteAllOnServer =
      deps?.deleteAllPushSubscriptions ?? (() => api.deleteAllPushSubscriptions());

    let deactivatedCount = 0;
    try {
      const res = await deleteAllOnServer();
      deactivatedCount = typeof res?.deactivatedCount === 'number' ? res.deactivatedCount : 0;
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(
          err,
          'Could not disable push notifications across all devices. Please try again.'
        ),
      };
    }

    // Best-effort local browser unsubscribe so this device immediately reflects disabled state
    try {
      const subscription = await getActiveSub();
      if (subscription && typeof subscription.unsubscribe === 'function') {
        await subscription.unsubscribe();
      }
    } catch {
      // Non-fatal
    }

    return {
      ok: true,
      status: 'DISABLED_ALL',
      deactivatedCount,
      message:
        deactivatedCount > 0
          ? `Push notifications disabled on all devices (${deactivatedCount} ${deactivatedCount === 1 ? 'device' : 'devices'} removed).`
          : 'Push notifications disabled on all devices.',
    };
  };

  inFlightPushAction = run().finally(() => {
    inFlightPushAction = null;
  });

  return inFlightPushAction;
}

/**
 * Triggers a temporary server-side test Web Push notification strictly for the
 * authenticated administrator's own active device subscriptions when server test mode is enabled.
 */
export async function sendTestWebPushNotification(
  deps?: WebPushClientDeps
): Promise<WebPushActionResult> {
  if (inFlightPushAction) {
    return inFlightPushAction;
  }

  const run = async (): Promise<WebPushActionResult> => {
    const sendTest = deps?.sendTestPush ?? (() => api.sendTestPush());
    try {
      const response = await sendTest();
      if (response.dispatched && response.deliveredCount > 0) {
        return {
          ok: true,
          status: 'TEST_SENT',
          message: response.message || 'Test push notification sent.',
          deactivatedCount: response.deactivatedCount,
        };
      }
      return {
        ok: false,
        status: 'ERROR',
        message:
          response.message || 'No active subscribed devices received the test push notification.',
        deactivatedCount: response.deactivatedCount,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        status: 'ERROR',
        message: formatErrorMessage(err, 'Failed to send test push notification.'),
      };
    }
  };

  inFlightPushAction = run().finally(() => {
    inFlightPushAction = null;
  });

  return inFlightPushAction;
}

/**
 * Silent re-sync invoked when the Service Worker notifies the app of `pushsubscriptionchange`.
 * NEVER requests notification permission; only renews/re-registers if permission is already granted.
 */
export async function syncExistingWebPushSubscriptionIfGranted(
  deps?: WebPushClientDeps
): Promise<boolean> {
  const support = detectWebPushSupport();
  if (!support.supported || support.permission !== 'granted') {
    return false;
  }

  const getConfig = deps?.getPushConfig ?? (() => api.getPushConfig());
  const registerOnServer =
    deps?.registerPushSubscription ?? ((payload) => api.registerPushSubscription(payload));

  try {
    const config = await getConfig();
    if (!config.enabled || !config.vapidPublicKey) {
      return false;
    }

    const applicationServerKey = urlBase64ToUint8Array(config.vapidPublicKey);
    const registration = await resolveReadyServiceWorkerRegistration(deps);
    if (!registration || !registration.pushManager) {
      return false;
    }

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription || !subscriptionsUseSameApplicationServerKey(subscription, applicationServerKey)) {
      if (subscription) {
        try {
          await subscription.unsubscribe();
        } catch {
          // Continue to renew
        }
      }
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }

    const keys = extractPushSubscriptionKeys(subscription);
    if (!subscription.endpoint || !keys) {
      return false;
    }

    const metadata = detectClientPushMetadata();
    await registerOnServer({
      endpoint: subscription.endpoint,
      expirationTime:
        typeof subscription.expirationTime === 'number' ? subscription.expirationTime : null,
      keys,
      deviceLabel: metadata.deviceLabel,
      platform: metadata.platform,
    });
    return true;
  } catch {
    return false;
  }
}
