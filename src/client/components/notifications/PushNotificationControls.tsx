import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BellOff,
  BellRing,
  CheckCircle2,
  AlertTriangle,
  Info,
  Smartphone,
  ShieldAlert,
  Trash2,
  Send,
} from 'lucide-react';
import type { AuthUser } from '../../../shared/types.ts';
import {
  type WebPushActionResult,
  type WebPushPermissionState,
  type WebPushStatusSnapshot,
  disableWebPushForAllDevices,
  disableWebPushForCurrentDevice,
  enableWebPushForCurrentDevice,
  getWebPushStatus,
  sendTestWebPushNotification,
} from '../../pwa/webPushClient.ts';

interface PushNotificationControlsProps {
  currentUser: AuthUser;
}

function getPermissionLabel(permission: WebPushPermissionState): string {
  switch (permission) {
    case 'granted':
      return 'Allowed';
    case 'denied':
      return 'Blocked';
    case 'default':
      return 'Not requested';
    default:
      return 'Unsupported';
  }
}

function getPermissionBadgeClasses(permission: WebPushPermissionState): string {
  switch (permission) {
    case 'granted':
      return 'bg-emerald-950/70 text-emerald-300 border-emerald-800/70';
    case 'denied':
      return 'bg-rose-950/70 text-rose-300 border-rose-800/70';
    case 'default':
      return 'bg-slate-800 text-slate-300 border-slate-700';
    default:
      return 'bg-amber-950/60 text-amber-300 border-amber-800/60';
  }
}

export const PushNotificationControls: React.FC<PushNotificationControlsProps> = ({
  currentUser,
}) => {
  const [status, setStatus] = useState<WebPushStatusSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<
    'enable' | 'disable-device' | 'disable-all' | 'send-test' | null
  >(null);
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const userIdentityKey = `${currentUser.companyId}:${currentUser.userId || currentUser.id}:${currentUser.isPreview ? 'preview' : 'live'}`;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refreshStatus = useCallback(async () => {
    if (currentUser.isPreview) {
      setStatus(null);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    try {
      const next = await getWebPushStatus();
      if (isMountedRef.current) {
        setStatus(next);
      }
    } catch {
      if (isMountedRef.current) {
        setFeedback({
          tone: 'error',
          message: 'Unable to check push notification status on this device.',
        });
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [currentUser.isPreview]);

  useEffect(() => {
    setFeedback(null);
    void refreshStatus();
  }, [refreshStatus, userIdentityKey]);

  const applyActionResult = async (result: WebPushActionResult) => {
    if (!isMountedRef.current) return;
    setFeedback({
      tone: result.ok
        ? 'success'
        : result.status === 'PERMISSION_DISMISSED' || result.status === 'SERVER_DISABLED'
          ? 'info'
          : 'error',
      message: result.message,
    });
    await refreshStatus();
  };

  const handleEnable = async () => {
    if (busyAction || currentUser.isPreview) return;
    setBusyAction('enable');
    setFeedback(null);
    try {
      const result = await enableWebPushForCurrentDevice();
      await applyActionResult(result);
    } finally {
      if (isMountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDisableDevice = async () => {
    if (busyAction || currentUser.isPreview) return;
    setBusyAction('disable-device');
    setFeedback(null);
    try {
      const result = await disableWebPushForCurrentDevice();
      await applyActionResult(result);
    } finally {
      if (isMountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleDisableAll = async () => {
    if (busyAction || currentUser.isPreview) return;
    setBusyAction('disable-all');
    setFeedback(null);
    try {
      const result = await disableWebPushForAllDevices();
      await applyActionResult(result);
    } finally {
      if (isMountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleSendTestPush = async () => {
    if (
      busyAction ||
      currentUser.isPreview ||
      (currentUser.role !== 'ADMIN' && currentUser.role !== 'SUPER_ADMIN')
    ) {
      return;
    }
    setBusyAction('send-test');
    setFeedback(null);
    try {
      const result = await sendTestWebPushNotification();
      await applyActionResult(result);
    } finally {
      if (isMountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  if (currentUser.isPreview) {
    return (
      <section
        id="push-notification-controls-panel"
        aria-label="Mobile push notification settings"
        className="px-4 py-3 bg-slate-950/65 border-b border-slate-800 space-y-2"
      >
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
          <BellRing className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span>Device Push Alerts</span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Push notifications are disabled in preview mode. Sign in with a live account to receive
          Check-in and Check-out push alerts on your devices.
        </p>
      </section>
    );
  }

  const support = status?.support;
  const permission: WebPushPermissionState = status?.permission ?? 'unsupported';
  const isSubscribed = Boolean(status?.isSubscribedOnThisDevice);
  const canEnableOnDevice = Boolean(
    status &&
      support?.supported &&
      status.serverEnabled &&
      status.vapidConfigured &&
      permission !== 'denied' &&
      !isSubscribed
  );
  const canSendTestPush = Boolean(
    !currentUser.isPreview &&
      (currentUser.role === 'ADMIN' || currentUser.role === 'SUPER_ADMIN') &&
      status?.serverEnabled &&
      status?.testPushEnabled
  );
  const isBusy = busyAction !== null;

  return (
    <section
      id="push-notification-controls-panel"
      aria-label="Mobile push notification settings"
      className="px-4 py-3 bg-slate-950/75 border-b border-slate-800 space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <BellRing className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span className="text-xs font-semibold text-slate-100 truncate">
            Device Push Alerts
          </span>
        </div>
        {status && (
          <span
            data-testid="push-permission-status"
            className={`text-[10px] font-medium px-2 py-0.5 rounded-full border shrink-0 ${getPermissionBadgeClasses(
              permission
            )}`}
          >
            Permission: {getPermissionLabel(permission)}
          </span>
        )}
      </div>

      {isLoading && !status ? (
        <p className="text-[11px] text-slate-400" role="status" aria-live="polite">
          Checking push notification availability...
        </p>
      ) : (
        <>
          {/* Current device status */}
          <div
            data-testid="push-device-status"
            className="flex items-center justify-between gap-2 text-[11px] text-slate-300"
          >
            <span className="text-slate-400">This device:</span>
            <span
              className={`font-medium ${
                isSubscribed
                  ? 'text-emerald-300'
                  : support?.supported
                    ? 'text-slate-300'
                    : 'text-amber-300'
              }`}
            >
              {isSubscribed
                ? 'Subscribed'
                : support?.supported
                  ? 'Not subscribed'
                  : 'Not available'}
            </span>
          </div>

          {/* iOS non-standalone guidance */}
          {support && !support.supported && support.reason === 'IOS_REQUIRES_HOME_SCREEN' && (
            <div
              data-testid="push-ios-guidance"
              className="rounded-lg bg-indigo-950/40 border border-indigo-800/50 p-2.5 text-[11px] text-indigo-200 space-y-1"
            >
              <div className="flex items-center gap-1.5 font-semibold text-indigo-100">
                <Smartphone className="w-3.5 h-3.5 shrink-0" />
                <span>Add to Home Screen on iPhone / iPad</span>
              </div>
              <p className="leading-relaxed text-indigo-200/90">
                {support.guidanceMessage}
              </p>
            </div>
          )}

          {/* Other unsupported browser / insecure context / older iOS guidance */}
          {support && !support.supported && support.reason !== 'IOS_REQUIRES_HOME_SCREEN' && (
            <div
              data-testid="push-unsupported-guidance"
              className="rounded-lg bg-amber-950/35 border border-amber-800/50 p-2.5 text-[11px] text-amber-200 flex items-start gap-2"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                {support.guidanceMessage ||
                  'Push notifications are not supported in this browser.'}
              </p>
            </div>
          )}

          {/* Permission denied guidance (never re-prompts automatically) */}
          {support?.supported && permission === 'denied' && (
            <div
              data-testid="push-denied-guidance"
              className="rounded-lg bg-rose-950/35 border border-rose-800/50 p-2.5 text-[11px] text-rose-200 flex items-start gap-2"
            >
              <ShieldAlert className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                Notifications are blocked for CoreERP in this browser. Update your browser or device
                notification settings to allow alerts, then refresh this page.
              </p>
            </div>
          )}

          {/* Server disabled notice */}
          {support?.supported && status && !status.configError && !status.serverEnabled && (
            <div
              data-testid="push-server-disabled-notice"
              className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 text-[11px] text-slate-400 flex items-start gap-2"
            >
              <Info className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                Push notifications are currently turned off on this server. In-app notifications
                continue to work normally.
              </p>
            </div>
          )}

          {/* Config error notice */}
          {status?.configError && (
            <div
              role="alert"
              className="rounded-lg bg-rose-950/35 border border-rose-800/50 p-2 text-[11px] text-rose-200"
            >
              {status.configError}
            </div>
          )}

          {/* Action buttons */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {canEnableOnDevice && (
              <button
                type="button"
                onClick={() => void handleEnable()}
                disabled={isBusy}
                className="flex-1 min-w-[10rem] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                aria-label="Enable Push Notifications"
              >
                <BellRing className="w-3.5 h-3.5" />
                <span>
                  {busyAction === 'enable' ? 'Enabling...' : 'Enable Push Notifications'}
                </span>
              </button>
            )}

            {isSubscribed && (
              <button
                type="button"
                onClick={() => void handleDisableDevice()}
                disabled={isBusy}
                className="flex-1 min-w-[8rem] inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 text-slate-200 text-[11px] font-medium transition-colors cursor-pointer"
                aria-label="Disable this device"
              >
                <BellOff className="w-3.5 h-3.5 text-amber-300" />
                <span>
                  {busyAction === 'disable-device' ? 'Disabling...' : 'Disable this device'}
                </span>
              </button>
            )}

            {canSendTestPush && (
              <button
                type="button"
                onClick={() => void handleSendTestPush()}
                disabled={isBusy}
                data-testid="send-test-push-btn"
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-700/70 disabled:opacity-50 text-emerald-200 text-[11px] font-medium transition-colors cursor-pointer"
                aria-label="Send Test Push"
                title="Send a temporary test push notification to your active subscribed devices"
              >
                <Send className="w-3.5 h-3.5" />
                <span>
                  {busyAction === 'send-test' ? 'Sending test...' : 'Send Test Push'}
                </span>
              </button>
            )}

            {status?.serverEnabled && (
              <button
                type="button"
                onClick={() => void handleDisableAll()}
                disabled={isBusy}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-950/50 border border-slate-700 hover:border-rose-800/70 disabled:opacity-50 text-slate-300 hover:text-rose-200 text-[11px] font-medium transition-colors cursor-pointer"
                aria-label="Disable all devices"
                title="Remove push subscriptions for your account across all devices"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {busyAction === 'disable-all' ? 'Removing...' : 'Disable all devices'}
                </span>
              </button>
            )}
          </div>

          {/* Live feedback banner */}
          {feedback && (
            <div
              role="status"
              aria-live="polite"
              data-testid="push-feedback-banner"
              className={`rounded-lg px-2.5 py-2 text-[11px] flex items-start gap-1.5 border ${
                feedback.tone === 'success'
                  ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200'
                  : feedback.tone === 'info'
                    ? 'bg-slate-900 border-slate-700 text-slate-300'
                    : 'bg-rose-950/40 border-rose-800/60 text-rose-200'
              }`}
            >
              {feedback.tone === 'success' ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              ) : feedback.tone === 'info' ? (
                <Info className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
              )}
              <span className="leading-snug">{feedback.message}</span>
            </div>
          )}
        </>
      )}
    </section>
  );
};
