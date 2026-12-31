// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationsDropdown } from '../../src/client/components/notifications/NotificationsDropdown.tsx';
import { PushNotificationControls } from '../../src/client/components/notifications/PushNotificationControls.tsx';
import {
  detectClientPushMetadata,
  detectWebPushSupport,
  disableWebPushForAllDevices,
  disableWebPushForCurrentDevice,
  enableWebPushForCurrentDevice,
  getWebPushStatus,
  resetWebPushInFlightLockForTesting,
  sendTestWebPushNotification,
  syncExistingWebPushSubscriptionIfGranted,
  urlBase64ToUint8Array,
} from '../../src/client/pwa/webPushClient.ts';
import {
  cleanupCurrentDevicePushOnAccountSwitch,
  cleanupCurrentDevicePushOnLogout,
} from '../../src/client/pwa/pushLifecycle.ts';
import { api } from '../../src/client/services/api.ts';
import type { AuthUser, RegisterPushSubscriptionRequest } from '../../src/shared/types.ts';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

// Deterministic valid 65-byte uncompressed P-256 public key (0x04 + 64 bytes) encoded as base64url
function makeValidVapidKeyBase64Url(fillByte = 0x2a): string {
  const bytes = new Uint8Array(65);
  bytes[0] = 0x04;
  bytes.fill(fillByte, 1);
  return Buffer.from(bytes).toString('base64url');
}

const VALID_VAPID_PUBLIC_KEY = makeValidVapidKeyBase64Url(0x2a);
const ROTATED_VAPID_PUBLIC_KEY = makeValidVapidKeyBase64Url(0x5b);

const EMPLOYEE_USER: AuthUser = {
  id: '55555555-5555-4555-8555-555555555555',
  userId: '55555555-5555-4555-8555-555555555555',
  companyId: COMPANY_ID,
  email: 'asha@acme.test',
  fullName: 'Asha Rao',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

const ADMIN_USER: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '33333333-3333-4333-8333-333333333333',
  companyId: COMPANY_ID,
  email: 'admin@acme.test',
  fullName: 'Acme Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

function createFakePushSubscription(options?: {
  endpoint?: string;
  vapidKeyBase64Url?: string;
  p256dh?: string;
  auth?: string;
  unsubscribeImpl?: () => Promise<boolean>;
}): PushSubscription {
  const endpoint = options?.endpoint ?? 'https://fcm.googleapis.com/fcm/send/mock-device-1';
  const p256dh = options?.p256dh ?? 'BOr_MockP256dhKeyValueForUnitTestsOnly0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM';
  const auth = options?.auth ?? 'MockAuthSecret12345678';
  const keyBytes = options?.vapidKeyBase64Url
    ? urlBase64ToUint8Array(options.vapidKeyBase64Url)
    : urlBase64ToUint8Array(VALID_VAPID_PUBLIC_KEY);

  return {
    endpoint,
    expirationTime: null,
    options: {
      userVisibleOnly: true,
      applicationServerKey: keyBytes.buffer,
    },
    getKey: vi.fn((name: PushEncryptionKeyName) => {
      if (name === 'p256dh') return new TextEncoder().encode('p256dh-raw').buffer;
      return new TextEncoder().encode('auth-raw').buffer;
    }),
    toJSON: vi.fn(() => ({
      endpoint,
      expirationTime: null,
      keys: { p256dh, auth },
    })),
    unsubscribe: vi.fn(options?.unsubscribeImpl ?? (async () => true)),
  } as unknown as PushSubscription;
}

function configureBrowserEnvironment(config: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  isSecureContext?: boolean;
  isStandalone?: boolean;
  hasServiceWorker?: boolean;
  hasPushManager?: boolean;
  permission?: NotificationPermission | 'missing';
  requestPermissionResult?: NotificationPermission;
  existingSubscription?: PushSubscription | null;
  subscribedResult?: PushSubscription;
}) {
  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    value: config.isSecureContext ?? true,
  });
  Object.defineProperty(window, 'self', {
    configurable: true,
    value: window,
  });
  Object.defineProperty(window, 'top', {
    configurable: true,
    value: window,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(display-mode: standalone)' ? Boolean(config.isStandalone) : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });

  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value:
      config.userAgent ??
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  });
  Object.defineProperty(navigator, 'platform', {
    configurable: true,
    value: config.platform ?? 'Linux armv81',
  });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    configurable: true,
    value: config.maxTouchPoints ?? 5,
  });
  Object.defineProperty(navigator, 'standalone' as any, {
    configurable: true,
    value: Boolean(config.isStandalone),
  });

  if (config.hasPushManager === false) {
    delete (window as any).PushManager;
  } else {
    (window as any).PushManager = function MockPushManager() {};
  }

  let currentPermission: NotificationPermission =
    config.permission && config.permission !== 'missing' ? config.permission : 'default';

  const requestPermissionMock = vi.fn(async () => {
    currentPermission = config.requestPermissionResult ?? 'granted';
    return currentPermission;
  });

  if (config.permission === 'missing') {
    delete (window as any).Notification;
  } else {
    const MockNotification: any = function Notification() {};
    Object.defineProperty(MockNotification, 'permission', {
      configurable: true,
      get: () => currentPermission,
    });
    MockNotification.requestPermission = requestPermissionMock;
    (window as any).Notification = MockNotification;
  }

  let activeSub: PushSubscription | null = config.existingSubscription ?? null;

  const getSubscriptionMock = vi.fn(async () => activeSub);
  const subscribeMock = vi.fn(async () => {
    activeSub = config.subscribedResult ?? createFakePushSubscription();
    return activeSub;
  });

  const registration: any = {
    active: { state: 'activated', postMessage: vi.fn() },
    installing: null,
    waiting: null,
    addEventListener: vi.fn(),
    pushManager: {
      getSubscription: getSubscriptionMock,
      subscribe: subscribeMock,
    },
  };

  const getRegistrationMock = vi.fn(async () => registration);
  const registerMock = vi.fn(async () => registration);

  if (config.hasServiceWorker === false) {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: undefined,
    });
  } else {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: registration.active,
        ready: Promise.resolve(registration),
        getRegistration: getRegistrationMock,
        register: registerMock,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
  }

  return {
    requestPermissionMock,
    getSubscriptionMock,
    subscribeMock,
    getRegistrationMock,
    registerMock,
    registration,
    setActiveSub: (sub: PushSubscription | null) => {
      activeSub = sub;
    },
    setPermission: (perm: NotificationPermission) => {
      currentPermission = perm;
    },
  };
}

function createPushServiceWorkerHarness(options?: {
  clients?: Array<{
    url: string;
    focused?: boolean;
    visibilityState?: string;
    focus?: ReturnType<typeof vi.fn>;
    postMessage?: ReturnType<typeof vi.fn>;
    navigate?: ReturnType<typeof vi.fn>;
  }>;
}) {
  const swSource = fs.readFileSync(path.resolve(PUBLIC_DIR, 'sw.js'), 'utf8');
  const listeners = new Map<string, Array<(event: any) => void>>();
  const cacheStore = new Map<string, Map<string, any>>();

  const showNotificationMock = vi.fn(async (_title: string, _opts?: any) => undefined);
  const openWindowMock = vi.fn(async () => ({ focused: true }));
  const windowClients = options?.clients ?? [];
  const matchAllMock = vi.fn(async () => windowClients);

  const cachesApi = {
    keys: vi.fn(async () => Array.from(cacheStore.keys())),
    delete: vi.fn(async (k: string) => cacheStore.delete(k)),
    open: vi.fn(async (name: string) => {
      let bucket = cacheStore.get(name);
      if (!bucket) {
        bucket = new Map();
        cacheStore.set(name, bucket);
      }
      return {
        put: async (req: any, res: any) => bucket!.set(typeof req === 'string' ? req : req.url, res),
        match: async (req: any) => bucket!.get(typeof req === 'string' ? req : req.url),
      };
    }),
    match: vi.fn(async () => undefined),
  };

  const selfMock: any = {
    location: { origin: 'https://erp.coreerp.test' },
    skipWaiting: vi.fn(async () => undefined),
    registration: {
      showNotification: showNotificationMock,
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: matchAllMock,
      openWindow: openWindowMock,
    },
    addEventListener(type: string, cb: (event: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
  };

  const sandbox = {
    self: selfMock,
    caches: cachesApi,
    fetch: vi.fn(async () => ({
      ok: true,
      status: 200,
      type: 'basic',
      headers: new Headers({ 'Cache-Control': 'public, max-age=3600' }),
      clone() {
        return this;
      },
    })),
    Request: class MockReq {
      url: string;
      method: string;
      mode: string;
      headers: Headers;
      constructor(input: string, init: any = {}) {
        this.url = input.startsWith('/') ? `https://erp.coreerp.test${input}` : input;
        this.method = (init.method || 'GET').toUpperCase();
        this.mode = init.mode || 'cors';
        this.headers = new Headers(init.headers || {});
      }
    },
    Response: class MockRes {
      status: number;
      constructor(public body: string, init: any = {}) {
        this.status = init.status ?? 200;
      }
    },
    URL,
    Headers,
  };

  vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

  const dispatchEvent = async (type: string, eventInit: Record<string, any>) => {
    const pending: Promise<unknown>[] = [];
    const handlers = listeners.get(type) ?? [];
    for (const handler of handlers) {
      handler({
        ...eventInit,
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p));
        },
      });
    }
    await Promise.all(pending);
  };

  const dispatchFetch = async (url: string, method = 'GET') => {
    let responded = false;
    const handlers = listeners.get('fetch') ?? [];
    for (const handler of handlers) {
      handler({
        request: new sandbox.Request(url, { method }),
        respondWith(p: Promise<unknown>) {
          responded = true;
          return p;
        },
      });
    }
    return responded;
  };

  return {
    showNotificationMock,
    openWindowMock,
    matchAllMock,
    cachesApi,
    dispatchEvent,
    dispatchFetch,
  };
}

describe('CoreERP Phase 2D — Mobile PWA Web Push, Service Worker & Opt-in UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetWebPushInFlightLockForTesting();
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    resetWebPushInFlightLockForTesting();
  });

  describe('1. Browser & Mobile Platform Support Detection and VAPID Key Conversion', () => {
    it('detects Android Chrome browser, Android installed PWA, Desktop browsers, and unsupported contexts accurately', () => {
      // Android Chrome browser tab -> supported
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        isStandalone: false,
      });
      const androidBrowser = detectWebPushSupport();
      expect(androidBrowser.supported).toBe(true);
      expect(androidBrowser.isAndroid).toBe(true);
      expect(androidBrowser.isStandalone).toBe(false);
      expect(detectClientPushMetadata()).toEqual({
        platform: 'android-web',
        deviceLabel: 'Android Chrome',
      });

      // Android Edge installed PWA -> supported
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
        isStandalone: true,
      });
      expect(detectWebPushSupport().supported).toBe(true);
      expect(detectClientPushMetadata()).toEqual({
        platform: 'android-pwa',
        deviceLabel: 'Android Edge App',
      });

      // Desktop Firefox -> supported
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
        platform: 'Linux x86_64',
        isStandalone: false,
      });
      expect(detectWebPushSupport().supported).toBe(true);
      expect(detectClientPushMetadata()).toEqual({
        platform: 'desktop-web',
        deviceLabel: 'Desktop Firefox',
      });

      // Insecure HTTP context -> unsupported
      configureBrowserEnvironment({ isSecureContext: false });
      const insecure = detectWebPushSupport();
      expect(insecure.supported).toBe(false);
      expect(insecure.reason).toBe('INSECURE_CONTEXT');

      // Missing PushManager -> unsupported browser
      configureBrowserEnvironment({ hasPushManager: false });
      const noPush = detectWebPushSupport();
      expect(noPush.supported).toBe(false);
      expect(noPush.reason).toBe('UNSUPPORTED_BROWSER');
    });

    it('enforces iOS/iPadOS Home Screen standalone requirement and never claims push is supported in a normal Safari tab', () => {
      // iPhone in regular Safari tab -> NOT supported, must show Home Screen guidance
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        isStandalone: false,
        hasPushManager: true,
      });
      const iosTab = detectWebPushSupport();
      expect(iosTab.supported).toBe(false);
      expect(iosTab.isIOS).toBe(true);
      expect(iosTab.isStandalone).toBe(false);
      expect(iosTab.reason).toBe('IOS_REQUIRES_HOME_SCREEN');
      expect(iosTab.guidanceMessage).toContain('Add to Home Screen');

      // iPhone launched from Home Screen (iOS 16.4+) -> supported
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        isStandalone: true,
        hasPushManager: true,
      });
      const iosStandalone = detectWebPushSupport();
      expect(iosStandalone.supported).toBe(true);
      expect(iosStandalone.isIOS).toBe(true);
      expect(iosStandalone.isStandalone).toBe(true);
      expect(detectClientPushMetadata()).toEqual({
        platform: 'ios-pwa',
        deviceLabel: 'iPhone Home Screen App',
      });

      // Older iOS (< 16.4) in standalone mode without PushManager -> IOS_VERSION_UNSUPPORTED
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 15_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        platform: 'iPad',
        isStandalone: true,
        hasPushManager: false,
      });
      const oldIos = detectWebPushSupport();
      expect(oldIos.supported).toBe(false);
      expect(oldIos.reason).toBe('IOS_VERSION_UNSUPPORTED');
    });

    it('converts valid base64url VAPID public keys to 65-byte Uint8Array and rejects malformed keys', () => {
      const converted = urlBase64ToUint8Array(VALID_VAPID_PUBLIC_KEY);
      expect(converted).toBeInstanceOf(Uint8Array);
      expect(converted.length).toBe(65);
      expect(converted[0]).toBe(0x04);
      expect(converted[1]).toBe(0x2a);

      expect(() => urlBase64ToUint8Array('')).toThrow();
      expect(() => urlBase64ToUint8Array('not+valid/base64url=')).toThrow();
      expect(() => urlBase64ToUint8Array(Buffer.alloc(32, 0x04).toString('base64url'))).toThrow();
      expect(() => urlBase64ToUint8Array(Buffer.alloc(65, 0x02).toString('base64url'))).toThrow();
    });
  });

  describe('2. Client Registration Lifecycle — Permission, Reuse, Renewal, Duplicate Prevention & Disable', () => {
    it('never requests permission during status checks, creates & registers a new subscription on explicit enable, and never stores secrets in client storage', async () => {
      const env = configureBrowserEnvironment({
        permission: 'default',
        requestPermissionResult: 'granted',
        existingSubscription: null,
      });

      const getConfig = vi.fn(async () => ({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      }));
      const registerSub = vi.fn(async (_data: RegisterPushSubscriptionRequest) => ({
        id: 'sub-row-1',
        endpointHash: 'a'.repeat(64),
        deviceLabel: 'Android Chrome',
        platform: 'android-web',
        isActive: true,
        createdAt: '2026-12-27T05:00:00.000Z',
        updatedAt: '2026-12-27T05:00:00.000Z',
      }));

      // Read-only status check MUST NOT call Notification.requestPermission()
      const initialStatus = await getWebPushStatus({ getPushConfig: getConfig });
      expect(initialStatus.isSubscribedOnThisDevice).toBe(false);
      expect(initialStatus.permission).toBe('default');
      expect(env.requestPermissionMock).not.toHaveBeenCalled();

      // Explicit user action -> requests permission, subscribes, and posts to server
      const res = await enableWebPushForCurrentDevice({
        getPushConfig: getConfig,
        registerPushSubscription: registerSub,
      });
      expect(res.ok).toBe(true);
      expect(res.status).toBe('ENABLED');
      expect(env.requestPermissionMock).toHaveBeenCalledTimes(1);
      expect(env.subscribeMock).toHaveBeenCalledTimes(1);
      expect(registerSub).toHaveBeenCalledTimes(1);
      expect(registerSub.mock.calls[0][0]).toMatchObject({
        endpoint: 'https://fcm.googleapis.com/fcm/send/mock-device-1',
        platform: 'android-web',
        deviceLabel: 'Android Chrome',
      });

      // Zero secrets stored in localStorage or sessionStorage
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);
    });

    it('reuses existing matching subscription without duplicate PushManager.subscribe(), renews stale VAPID key, and deduplicates rapid clicks', async () => {
      const existingSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/existing-1',
        vapidKeyBase64Url: VALID_VAPID_PUBLIC_KEY,
      });
      const env = configureBrowserEnvironment({
        permission: 'granted',
        existingSubscription: existingSub,
      });

      const registerSub = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return {
          id: 'sub-existing',
          endpointHash: 'b'.repeat(64),
          deviceLabel: 'Android Chrome',
          platform: 'android-web',
          isActive: true,
          createdAt: '2026-12-27T05:00:00.000Z',
          updatedAt: '2026-12-27T05:00:00.000Z',
        };
      });
      const getConfig = vi.fn(async () => ({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      }));

      // Rapid double-click -> serialized via in-flight lock so only ONE server call executes
      const [r1, r2] = await Promise.all([
        enableWebPushForCurrentDevice({ getPushConfig: getConfig, registerPushSubscription: registerSub }),
        enableWebPushForCurrentDevice({ getPushConfig: getConfig, registerPushSubscription: registerSub }),
      ]);
      expect(r1.status).toBe('REUSED_EXISTING');
      expect(r2.status).toBe('REUSED_EXISTING');
      expect(env.subscribeMock).not.toHaveBeenCalled();
      expect(registerSub).toHaveBeenCalledTimes(1);

      // Server rotated VAPID key -> old subscription unsubscribed and renewed cleanly
      const getRotatedConfig = vi.fn(async () => ({
        enabled: true,
        vapidPublicKey: ROTATED_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      }));
      const rotatedRes = await enableWebPushForCurrentDevice({
        getPushConfig: getRotatedConfig,
        registerPushSubscription: registerSub,
      });
      expect(rotatedRes.ok).toBe(true);
      expect(rotatedRes.status).toBe('ENABLED');
      expect(existingSub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(env.subscribeMock).toHaveBeenCalledTimes(1);
    });

    it('handles denied permission gracefully without prompting again, rolls back on server failure, and supports disable-this-device & disable-all-devices', async () => {
      // 1. Denied permission -> never calls requestPermission
      const deniedEnv = configureBrowserEnvironment({ permission: 'denied' });
      const deniedRes = await enableWebPushForCurrentDevice({
        getPushConfig: vi.fn(async () => ({
          enabled: true,
          vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
          maxSubscriptionsPerUser: 10,
        })),
      });
      expect(deniedRes.ok).toBe(false);
      expect(deniedRes.status).toBe('PERMISSION_DENIED');
      expect(deniedEnv.requestPermissionMock).not.toHaveBeenCalled();

      // 2. Rollback local subscription if server registration fails
      const freshSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/rollback-me',
      });
      configureBrowserEnvironment({
        permission: 'granted',
        existingSubscription: null,
        subscribedResult: freshSub,
      });
      const failedReg = await enableWebPushForCurrentDevice({
        getPushConfig: vi.fn(async () => ({
          enabled: true,
          vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
          maxSubscriptionsPerUser: 10,
        })),
        registerPushSubscription: vi.fn(async () => {
          throw new Error('Server rejected endpoint');
        }),
      });
      expect(failedReg.ok).toBe(false);
      expect(freshSub.unsubscribe).toHaveBeenCalledTimes(1);

      // 3. Disable this device only sends endpointHash to DELETE /subscriptions & unsubscribes locally
      const deviceSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/device-only',
      });
      configureBrowserEnvironment({ permission: 'granted', existingSubscription: deviceSub });
      const deleteOne = vi.fn(async () => ({ success: true as const, deactivated: true }));
      const disableOneRes = await disableWebPushForCurrentDevice({
        deletePushSubscription: deleteOne,
        computeEndpointHash: async () => 'c'.repeat(64),
      });
      expect(disableOneRes.ok).toBe(true);
      expect(disableOneRes.status).toBe('DISABLED_DEVICE');
      expect(deleteOne).toHaveBeenCalledWith({ endpointHash: 'c'.repeat(64) });
      expect(deviceSub.unsubscribe).toHaveBeenCalledTimes(1);

      // 4. Disable all devices calls DELETE /subscriptions/all & unsubscribes locally
      const allSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/device-all',
      });
      configureBrowserEnvironment({ permission: 'granted', existingSubscription: allSub });
      const deleteAll = vi.fn(async () => ({ success: true as const, deactivatedCount: 3 }));
      const disableAllRes = await disableWebPushForAllDevices({
        deleteAllPushSubscriptions: deleteAll,
      });
      expect(disableAllRes.ok).toBe(true);
      expect(disableAllRes.status).toBe('DISABLED_ALL');
      expect(disableAllRes.deactivatedCount).toBe(3);
      expect(deleteAll).toHaveBeenCalledTimes(1);
      expect(allSub.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('re-syncs silently on pushsubscriptionchange when granted (never prompting when default) and keeps logout/account-switch cleanup fail-safe', async () => {
      // When permission is default -> silent sync does nothing and never prompts
      const defaultEnv = configureBrowserEnvironment({ permission: 'default' });
      expect(await syncExistingWebPushSubscriptionIfGranted()).toBe(false);
      expect(defaultEnv.requestPermissionMock).not.toHaveBeenCalled();

      // When permission is granted -> silent sync registers rotated subscription
      const rotatedSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/rotated-by-browser',
      });
      configureBrowserEnvironment({ permission: 'granted', existingSubscription: rotatedSub });
      const registerSub = vi.fn(async () => ({
        id: 'sub-rotated',
        endpointHash: 'd'.repeat(64),
        deviceLabel: 'Android Chrome',
        platform: 'android-web',
        isActive: true,
        createdAt: '2026-12-27T05:00:00.000Z',
        updatedAt: '2026-12-27T05:00:00.000Z',
      }));
      const synced = await syncExistingWebPushSubscriptionIfGranted({
        getPushConfig: async () => ({
          enabled: true,
          vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
          maxSubscriptionsPerUser: 10,
        }),
        registerPushSubscription: registerSub,
      });
      expect(synced).toBe(true);
      expect(registerSub).toHaveBeenCalledTimes(1);

      // Logout cleanup never throws even if server deactivation rejects, and still unsubscribes locally
      const logoutSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/logout-device',
      });
      configureBrowserEnvironment({ permission: 'granted', existingSubscription: logoutSub });
      const logoutRes = await cleanupCurrentDevicePushOnLogout(async () => {
        throw new Error('Network unavailable during logout');
      });
      expect(logoutRes.hadSubscription).toBe(true);
      expect(logoutRes.unsubscribedLocally).toBe(true);
      expect(logoutSub.unsubscribe).toHaveBeenCalledTimes(1);

      // Account-switch cleanup unsubscribes prior browser subscription cleanly
      const prevAccountSub = createFakePushSubscription({
        endpoint: 'https://fcm.googleapis.com/fcm/send/prev-user-device',
      });
      configureBrowserEnvironment({ permission: 'granted', existingSubscription: prevAccountSub });
      expect(await cleanupCurrentDevicePushOnAccountSwitch()).toBe(true);
      expect(prevAccountSub.unsubscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('3. Accessible Opt-in UI in NotificationsDropdown & PushNotificationControls', () => {
    it('integrates Push Alerts toggle into NotificationsDropdown without auto-prompting and enables/disables via explicit clicks', async () => {
      const sub = createFakePushSubscription();
      const env = configureBrowserEnvironment({
        permission: 'default',
        requestPermissionResult: 'granted',
        existingSubscription: null,
        subscribedResult: sub,
      });

      vi.spyOn(api, 'getNotifications').mockResolvedValue({
        items: [],
        total: 0,
        unreadCount: 0,
        limit: 25,
        offset: 0,
        hasMore: false,
      });
      vi.spyOn(api, 'getPushConfig').mockResolvedValue({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      });
      const registerSpy = vi.spyOn(api, 'registerPushSubscription').mockResolvedValue({
        id: 'sub-ui-1',
        endpointHash: 'e'.repeat(64),
        deviceLabel: 'Android Chrome',
        platform: 'android-web',
        isActive: true,
        createdAt: '2026-12-27T05:00:00.000Z',
        updatedAt: '2026-12-27T05:00:00.000Z',
      });
      const deleteOneSpy = vi.spyOn(api, 'deletePushSubscription').mockResolvedValue({
        success: true,
        deactivated: true,
      });
      const deleteAllSpy = vi.spyOn(api, 'deleteAllPushSubscriptions').mockResolvedValue({
        success: true,
        deactivatedCount: 2,
      });

      render(<NotificationsDropdown currentUser={EMPLOYEE_USER} />);

      // Open bell dropdown -> zero automatic permission prompts
      fireEvent.click(screen.getByRole('button', { name: /Notifications/i }));
      expect(env.requestPermissionMock).not.toHaveBeenCalled();

      // Open Push Alerts panel -> displays status & Enable button, still zero permission prompts
      fireEvent.click(screen.getByRole('button', { name: /Push Alerts/i }));
      const enableBtn = await screen.findByRole('button', { name: 'Enable Push Notifications' });
      expect(env.requestPermissionMock).not.toHaveBeenCalled();
      expect(screen.getByTestId('push-permission-status').textContent).toContain('Not requested');
      expect(screen.getByTestId('push-device-status').textContent).toContain('Not subscribed');

      // Explicit user click -> requests permission, subscribes, updates UI
      fireEvent.click(enableBtn);
      await waitFor(() => {
        expect(env.requestPermissionMock).toHaveBeenCalledTimes(1);
        expect(registerSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-device-status').textContent).toContain('Subscribed');
        expect(
          (screen.getByRole('button', { name: 'Disable this device' }) as HTMLButtonElement)
            .disabled
        ).toBe(false);
      });

      // Disable this device button now visible and idle after status refresh settles
      const disableDeviceBtn = screen.getByRole('button', { name: 'Disable this device' });
      fireEvent.click(disableDeviceBtn);
      await waitFor(() => {
        expect(deleteOneSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-feedback-banner').textContent).toContain('disabled on this device');
        expect(
          (screen.getByRole('button', { name: 'Disable all devices' }) as HTMLButtonElement)
            .disabled
        ).toBe(false);
      });

      // Disable all devices button revokes all subscriptions for user once prior action completes
      const disableAllBtn = screen.getByRole('button', { name: 'Disable all devices' });
      fireEvent.click(disableAllBtn);
      await waitFor(() => {
        expect(deleteAllSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-feedback-banner').textContent).toContain('2 devices removed');
        expect(
          (screen.getByRole('button', { name: 'Disable all devices' }) as HTMLButtonElement)
            .disabled
        ).toBe(false);
      });
    });

    it('keeps action buttons disabled while post-action status refresh is in flight and executes Disable all devices once idle', async () => {
      const sub = createFakePushSubscription();
      configureBrowserEnvironment({
        permission: 'granted',
        existingSubscription: sub,
      });

      const pushConfig = {
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      };

      let resolvePostDisableRefresh: ((val: typeof pushConfig) => void) | null = null;
      const getConfigSpy = vi
        .spyOn(api, 'getPushConfig')
        // 1st call: initial mount status check
        .mockResolvedValueOnce(pushConfig)
        // 2nd call: post-disable-device refreshStatus() intentionally delayed (simulates slow CI tick)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePostDisableRefresh = resolve;
            })
        )
        // 3rd call: post-disable-all refreshStatus()
        .mockResolvedValue(pushConfig);

      const deleteOneSpy = vi.spyOn(api, 'deletePushSubscription').mockResolvedValue({
        success: true,
        deactivated: true,
      });
      const deleteAllSpy = vi.spyOn(api, 'deleteAllPushSubscriptions').mockResolvedValue({
        success: true,
        deactivatedCount: 2,
      });

      render(<PushNotificationControls currentUser={EMPLOYEE_USER} />);

      const disableDeviceBtn = await screen.findByRole('button', { name: 'Disable this device' });
      fireEvent.click(disableDeviceBtn);

      // Feedback banner renders before refreshStatus() finishes, while buttons must remain disabled
      await waitFor(() => {
        expect(deleteOneSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-feedback-banner').textContent).toContain('disabled on this device');
        expect(getConfigSpy).toHaveBeenCalledTimes(2);
      });

      const disableAllBtn = screen.getByRole('button', { name: 'Disable all devices' }) as HTMLButtonElement;
      expect(disableAllBtn.disabled).toBe(true);

      // Premature click while busy is safely ignored by the busyAction guard
      fireEvent.click(disableAllBtn);
      expect(deleteAllSpy).not.toHaveBeenCalled();

      // Finish delayed refreshStatus() -> busyAction clears and button becomes enabled
      resolvePostDisableRefresh!(pushConfig);
      await waitFor(() => {
        expect(
          (screen.getByRole('button', { name: 'Disable all devices' }) as HTMLButtonElement)
            .disabled
        ).toBe(false);
      });

      fireEvent.click(screen.getByRole('button', { name: 'Disable all devices' }));
      await waitFor(() => {
        expect(deleteAllSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-feedback-banner').textContent).toContain('2 devices removed');
      });
    });

    it('renders clear iOS Home Screen guidance, permission-denied guidance, and unsupported-browser messages', async () => {
      vi.spyOn(api, 'getPushConfig').mockResolvedValue({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
      });

      // 1. iOS Safari tab (not standalone) -> shows Home Screen instructions, hides Enable button
      configureBrowserEnvironment({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        isStandalone: false,
      });
      const { unmount } = render(<PushNotificationControls currentUser={ADMIN_USER} />);
      const iosGuide = await screen.findByTestId('push-ios-guidance');
      expect(iosGuide.textContent).toContain('Add to Home Screen');
      expect(screen.queryByRole('button', { name: 'Enable Push Notifications' })).toBeNull();
      unmount();

      // 2. Denied permission -> shows blocked guidance, hides Enable button
      configureBrowserEnvironment({ permission: 'denied' });
      const deniedView = render(<PushNotificationControls currentUser={ADMIN_USER} />);
      const deniedGuide = await screen.findByTestId('push-denied-guidance');
      expect(deniedGuide.textContent).toContain('Notifications are blocked');
      expect(screen.queryByRole('button', { name: 'Enable Push Notifications' })).toBeNull();
      deniedView.unmount();

      // 3. Unsupported browser -> shows unsupported guidance cleanly
      configureBrowserEnvironment({ hasPushManager: false });
      render(<PushNotificationControls currentUser={ADMIN_USER} />);
      const unsupported = await screen.findByTestId('push-unsupported-guidance');
      expect(unsupported.textContent).toContain('does not support Web Push');
    });
  });

  describe('4. Service Worker (public/sw.js) — Push Payload, Safe Click Navigation, Subscription Change & Cache Compatibility', () => {
    it('validates Phase 2C Check-in/Check-out push payloads safely, uses opaque tag, and never leaks extra sensitive fields', async () => {
      const sw = createPushServiceWorkerHarness();

      // Valid Phase 2C Check-in payload with extra unwanted/malicious fields that must be ignored
      await sw.dispatchEvent('push', {
        data: {
          json: () => ({
            type: 'BIOMETRIC_CHECK_IN',
            title: 'Check-in',
            body: 'Asha Rao checked in on 27 Dec 2026 at 09:05 AM',
            url: '/attendance',
            tag: 'biometric:att-123:in',
            notificationId: 'notif-001',
            rawTemplate: 'DO_NOT_EXPOSED_TEMPLATE',
            enrollmentId: '9999',
          }),
        },
      });

      expect(sw.showNotificationMock).toHaveBeenCalledTimes(1);
      const [title, opts] = sw.showNotificationMock.mock.calls[0];
      expect(title).toBe('Check-in');
      expect(opts).toEqual({
        body: 'Asha Rao checked in on 27 Dec 2026 at 09:05 AM',
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: 'biometric:att-123:in',
        renotify: false,
        data: {
          url: '/#/attendance',
          tab: 'attendance',
          notificationId: 'notif-001',
        },
      });
      expect(JSON.stringify(opts)).not.toContain('DO_NOT_EXPOSED_TEMPLATE');
      expect(JSON.stringify(opts)).not.toContain('9999');

      // Malformed / invalid JSON push payload -> safe fallback notification without crashing
      await sw.dispatchEvent('push', {
        data: {
          json: () => {
            throw new SyntaxError('Malformed JSON');
          },
        },
      });
      expect(sw.showNotificationMock).toHaveBeenCalledTimes(2);
      expect(sw.showNotificationMock.mock.calls[1][0]).toBe('CoreERP Notification');
      expect(sw.showNotificationMock.mock.calls[1][1].data.url).toBe('/#/dashboard');
    });

    it('focuses an open same-origin client on notificationclick, opens window when none exists, and blocks unsafe external URLs', async () => {
      const focusMock = vi.fn(async () => undefined);
      const postMessageMock = vi.fn();
      const swWithClient = createPushServiceWorkerHarness({
        clients: [
          {
            url: 'https://erp.coreerp.test/#/dashboard',
            focused: false,
            visibilityState: 'hidden',
            focus: focusMock,
            postMessage: postMessageMock,
          },
        ],
      });

      const closeMock = vi.fn();
      await swWithClient.dispatchEvent('notificationclick', {
        notification: {
          close: closeMock,
          data: { url: '/#/attendance', tab: 'attendance', notificationId: 'notif-001' },
        },
      });

      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(focusMock).toHaveBeenCalledTimes(1);
      expect(postMessageMock).toHaveBeenCalledWith({
        type: 'COREERP_NOTIFICATION_CLICK',
        tab: 'attendance',
        url: '/#/attendance',
        notificationId: 'notif-001',
      });
      expect(swWithClient.openWindowMock).not.toHaveBeenCalled();

      // No open same-origin client -> openWindow strictly within CoreERP origin
      // Unsafe external/protocol/API URLs MUST be blocked and fall back to /#/dashboard
      const swNoClient = createPushServiceWorkerHarness({
        clients: [{ url: 'https://evil.example.org/other-app' }],
      });

      for (const unsafeUrl of [
        'https://evil.example.org/phish',
        '//evil.example.org/phish',
        'javascript:alert(1)',
        '/api/auth/me',
        '/\\evil.example.org',
      ]) {
        swNoClient.openWindowMock.mockClear();
        await swNoClient.dispatchEvent('notificationclick', {
          notification: {
            close: vi.fn(),
            data: { url: unsafeUrl },
          },
        });
        expect(swNoClient.openWindowMock).toHaveBeenCalledWith(
          'https://erp.coreerp.test/#/dashboard'
        );
      }

      // Valid attendance URL opens /#/attendance on current origin
      swNoClient.openWindowMock.mockClear();
      await swNoClient.dispatchEvent('notificationclick', {
        notification: {
          close: vi.fn(),
          data: { url: '/attendance' },
        },
      });
      expect(swNoClient.openWindowMock).toHaveBeenCalledWith(
        'https://erp.coreerp.test/#/attendance'
      );
    });

    it('broadcasts pushsubscriptionchange to same-origin clients only and preserves existing /api/* bypass caching rules', async () => {
      const sameOriginPost = vi.fn();
      const crossOriginPost = vi.fn();
      const sw = createPushServiceWorkerHarness({
        clients: [
          { url: 'https://erp.coreerp.test/#/attendance', postMessage: sameOriginPost },
          { url: 'https://other.example.com/', postMessage: crossOriginPost },
        ],
      });

      await sw.dispatchEvent('pushsubscriptionchange', { newSubscription: { endpoint: 'https://fcm.googleapis.com/new' } });
      expect(sameOriginPost).toHaveBeenCalledWith({
        type: 'COREERP_PUSH_SUBSCRIPTION_CHANGED',
        hasNewSubscription: true,
      });
      expect(crossOriginPost).not.toHaveBeenCalled();

      // Existing SW backward compatibility: /api/* strictly bypassed, approved static assets intercepted
      expect(await sw.dispatchFetch('/api/notifications/push/subscriptions', 'GET')).toBe(false);
      expect(await sw.dispatchFetch('/api/auth/me', 'GET')).toBe(false);
      expect(await sw.dispatchFetch('/assets/main-abc123.js', 'GET')).toBe(true);
    });
  });

  describe('8. Temporary Admin Web Push Test UI & Role/Environment Gating', () => {
    it('shows "Send Test Push" only for non-preview ADMIN/SUPER_ADMIN when server enables test mode, and renders delivery feedback', async () => {
      configureBrowserEnvironment({
        permission: 'granted',
        existingSubscription: createFakePushSubscription(),
      });

      vi.spyOn(api, 'getPushConfig').mockResolvedValue({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
        testPushEnabled: true,
      });

      const sendTestSpy = vi.spyOn(api, 'sendTestPush').mockResolvedValue({
        dispatched: true,
        attemptedCount: 1,
        deliveredCount: 1,
        failedCount: 0,
        deactivatedCount: 0,
        message: 'Sent test push to 1 active device.',
      });

      render(<PushNotificationControls currentUser={ADMIN_USER} />);

      const testBtn = await screen.findByTestId('send-test-push-btn');
      expect(testBtn.textContent).toContain('Send Test Push');

      fireEvent.click(testBtn);

      await waitFor(() => {
        expect(sendTestSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('push-feedback-banner').textContent).toContain(
          'Sent test push to 1 active device.'
        );
      });

      cleanup();

      // SUPER_ADMIN also sees Send Test Push when server reports testPushEnabled: true
      render(
        <PushNotificationControls
          currentUser={{ ...ADMIN_USER, role: 'SUPER_ADMIN' }}
        />
      );
      expect(await screen.findByTestId('send-test-push-btn')).toBeTruthy();
    });

    it('hides "Send Test Push" for EMPLOYEE, VICE_ADMIN, preview users, and when server disables test mode', async () => {
      configureBrowserEnvironment({
        permission: 'granted',
        existingSubscription: createFakePushSubscription(),
      });

      const getConfigSpy = vi.spyOn(api, 'getPushConfig').mockResolvedValue({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
        testPushEnabled: true,
      });

      // EMPLOYEE never sees Send Test Push even if config has testPushEnabled=true
      render(<PushNotificationControls currentUser={EMPLOYEE_USER} />);
      await screen.findByTestId('push-device-status');
      expect(screen.queryByTestId('send-test-push-btn')).toBeNull();
      cleanup();

      // VICE_ADMIN never sees Send Test Push
      render(
        <PushNotificationControls
          currentUser={{ ...EMPLOYEE_USER, role: 'VICE_ADMIN' }}
        />
      );
      await screen.findByTestId('push-device-status');
      expect(screen.queryByTestId('send-test-push-btn')).toBeNull();
      cleanup();

      // ADMIN in production / testPushEnabled: false never sees Send Test Push
      getConfigSpy.mockResolvedValueOnce({
        enabled: true,
        vapidPublicKey: VALID_VAPID_PUBLIC_KEY,
        maxSubscriptionsPerUser: 10,
        testPushEnabled: false,
      });
      render(<PushNotificationControls currentUser={ADMIN_USER} />);
      await screen.findByTestId('push-device-status');
      expect(screen.queryByTestId('send-test-push-btn')).toBeNull();
      cleanup();

      // Preview admin never sees Send Test Push
      render(
        <PushNotificationControls
          currentUser={{ ...ADMIN_USER, isPreview: true }}
        />
      );
      expect(screen.queryByTestId('send-test-push-btn')).toBeNull();
    });

    it('sendTestWebPushNotification maps zero-delivery and API failures safely without throwing', async () => {
      const zeroResult = await sendTestWebPushNotification({
        sendTestPush: async () => ({
          dispatched: false,
          attemptedCount: 0,
          deliveredCount: 0,
          failedCount: 0,
          deactivatedCount: 0,
          message: 'No active push subscriptions found for your account.',
        }),
      });
      expect(zeroResult.ok).toBe(false);
      expect(zeroResult.status).toBe('ERROR');
      expect(zeroResult.message).toContain('No active push subscriptions found');

      const errorResult = await sendTestWebPushNotification({
        sendTestPush: async () => {
          throw new Error('Test Web Push notifications are disabled on this server.');
        },
      });
      expect(errorResult.ok).toBe(false);
      expect(errorResult.status).toBe('ERROR');
      expect(errorResult.message).toBe('Test Web Push notifications are disabled on this server.');
    });
  });
});
