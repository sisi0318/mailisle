import type { NewMailPreview, NotificationStatus } from '@mail/shared';
import { api, json } from './api';

const preferenceKey = 'mailisle-browser-notifications';
const recentKey = 'mailisle-recent-notifications';
const openEvent = 'mailisle-open-notification';
let enabled = false;
let recent: string[] = [];
let worker: Promise<ServiceWorkerRegistration | undefined> | undefined;

export function notificationPermission(): NotificationPermission | 'unavailable' {
  return window.isSecureContext && typeof Notification !== 'undefined' ? Notification.permission : 'unavailable';
}

export function webPushSupported(): boolean {
  return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;
}

export function browserNotificationsEnabled() {
  try { return (localStorage.getItem(preferenceKey) ?? String(enabled)) === 'true'; }
  catch { return enabled; }
}

function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded = value + '='.repeat((4 - (value.length % 4)) % 4);
  const base64 = padded.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

async function notificationWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (!('serviceWorker' in navigator)) return undefined;
  worker ??= navigator.serviceWorker.register('/mail-notifications.js').then(async registration => {
    await navigator.serviceWorker.ready.catch(() => undefined);
    return registration;
  }).catch(() => {
    worker = undefined;
    return undefined;
  });
  return worker;
}

export async function getWebPushEndpoint(): Promise<string | null> {
  if (!webPushSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/mail-notifications.js');
    const sub = await registration?.pushManager.getSubscription();
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

async function registerPushSubscription(vapidPublicKey: string): Promise<boolean> {
  if (!webPushSupported() || !vapidPublicKey) return false;
  const registration = await notificationWorker();
  if (!registration?.pushManager) return false;
  let sub = await registration.pushManager.getSubscription();
  if (!sub) {
    sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(vapidPublicKey),
    });
  }
  const serialized = sub.toJSON();
  const p256dh = serialized.keys?.p256dh;
  const auth = serialized.keys?.auth;
  if (!sub.endpoint || !p256dh || !auth) return false;
  await api<NotificationStatus>('/notifications/push/subscribe', json('POST', {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
  }));
  return true;
}

export async function unregisterPushSubscription(): Promise<void> {
  if (!webPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/mail-notifications.js');
    const sub = await registration?.pushManager.getSubscription();
    if (!sub) return;
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    await api<NotificationStatus>('/notifications/push/unsubscribe', json('POST', { endpoint })).catch(() => {});
  } catch { /* Ignore cleanup failure. */ }
}

/** Ensures an existing enabled browser notification preference also stays subscribed to Web Push. */
export async function syncWebPushSubscription(vapidPublicKey?: string): Promise<boolean> {
  if (!browserNotificationsEnabled() || notificationPermission() !== 'granted' || !vapidPublicKey) return false;
  try { return await registerPushSubscription(vapidPublicKey); }
  catch { return false; }
}

export async function setBrowserNotifications(value: boolean, vapidPublicKey?: string): Promise<{ enabled: boolean; webPushActive: boolean; pushWarning?: string }> {
  if (value) {
    const permission = notificationPermission();
    if (permission === 'unavailable' || (permission !== 'granted' && await Notification.requestPermission() !== 'granted')) {
      return { enabled: false, webPushActive: false };
    }
    let webPushActive = false;
    let pushWarning: string | undefined;
    if (webPushSupported() && vapidPublicKey) {
      try {
        webPushActive = await registerPushSubscription(vapidPublicKey);
      } catch {
        pushWarning = '已开启页面在线通知；当前浏览器未能注册离线 Web 推送（可能是推送服务不可达或隐私模式限制）。';
      }
    } else {
      void notificationWorker();
    }
    enabled = true;
    try { localStorage.setItem(preferenceKey, 'true'); } catch { /* Keep it enabled for this tab. */ }
    return { enabled: true, webPushActive, pushWarning };
  }

  enabled = false;
  try { localStorage.setItem(preferenceKey, 'false'); } catch { /* Keep it disabled for this tab. */ }
  await unregisterPushSubscription();
  return { enabled: false, webPushActive: false };
}

function recentNotifications(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey) ?? 'null');
    if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string');
  } catch { /* Storage may be blocked. */ }
  return recent;
}

export async function notifyNewMail(
  messageIds: string[],
  isConnected: () => boolean,
  options: { previews?: NewMailPreview[]; showDetails?: boolean } = {},
) {
  if (!browserNotificationsEnabled() || notificationPermission() !== 'granted') return;
  const show = async () => {
    const registration = await notificationWorker();
    if (!isConnected() || !browserNotificationsEnabled() || notificationPermission() !== 'granted') return;
    const previous = recentNotifications();
    const seen = new Set(previous);
    const fresh = [...new Set(messageIds)].filter(id => !seen.has(id));
    if (!fresh.length) return;
    const messageId = fresh.length === 1 ? fresh[0] : undefined;
    const freshSet = new Set(fresh);
    const freshPreviews = (options.previews ?? []).filter(item => freshSet.has(item.id));
    const showDetails = options.showDetails !== false && freshPreviews.length > 0;

    let title = '信屿 · 新邮件';
    let body = `收到 ${fresh.length} 封新的未读邮件`;
    if (showDetails) {
      if (fresh.length === 1) {
        title = `信屿 · ${freshPreviews[0].sender}`;
        body = freshPreviews[0].subject;
      } else {
        title = `信屿 · 收到 ${fresh.length} 封新邮件`;
        body = freshPreviews.slice(0, 3).map(item => `${item.sender}：${item.subject}`).join('\n');
      }
    }

    const notificationOptions: NotificationOptions = {
      body,
      // Keep the same tag as server-side Web Push so browsers coalesce duplicates automatically.
      tag: 'mailisle-' + fresh[0],
      icon: '/icon.svg',
      data: { messageId },
    };
    if (registration?.active) await registration.showNotification(title, notificationOptions);
    else {
      const notice = new Notification(title, notificationOptions);
      notice.onclick = () => {
        window.focus();
        window.dispatchEvent(new CustomEvent(openEvent, { detail: { messageId } }));
        notice.close();
      };
    }
    recent = [...fresh, ...previous].slice(0, 500);
    try { localStorage.setItem(recentKey, JSON.stringify(recent)); } catch { /* Fall back to this tab's history. */ }
  };
  if (navigator.locks) await navigator.locks.request('mailisle-new-mail-notification', show);
  else await show();
}

export function onOpenMailNotification(open: (messageId?: string) => void) {
  const handler = (event: Event) => open((event as CustomEvent<{ messageId?: string }>).detail?.messageId);
  const fromWorker = (event: MessageEvent) => {
    if (event.data?.type === openEvent) open(event.data.messageId);
  };
  window.addEventListener(openEvent, handler);
  navigator.serviceWorker?.addEventListener('message', fromWorker);
  return () => {
    window.removeEventListener(openEvent, handler);
    navigator.serviceWorker?.removeEventListener('message', fromWorker);
  };
}
