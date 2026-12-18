import { execFile } from 'node:child_process';
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign, type JsonWebKey } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { promisify } from 'node:util';
import { ProxyAgent } from 'proxy-agent';
import type { MailStore } from '@mail/db';
import { UserError, type MailService, type Vault } from '@mail/core';
import {
  defaultNotificationSettings,
  notificationSettingsSchema,
  PROJECT_URL,
  type NewMailEvent,
  type NewMailPreview,
  type NotificationSettings,
  type NotificationStatus,
  type PushSubscriptionInput,
} from '@mail/shared';

const execFileAsync = promisify(execFile);

const SETTINGS_KEY = 'notification-settings';
const VAPID_KEY = 'web-push-vapid';

export type VapidKeyPair = { publicKey: string; privateJwk: JsonWebKey };
export type DesktopPayload = { title: string; body: string; url?: string };
export type WebPushPayload = { title: string; body: string; messageId?: string; tag: string; url?: string };
export type PushHttpRequest = { url: string; headers: Record<string, string>; body: Buffer; proxy?: string };
export type PushHttpResponse = { status: number; text: string };
export type PushTransport = (req: PushHttpRequest) => Promise<PushHttpResponse>;
export type DesktopSender = (payload: DesktopPayload) => Promise<void>;

export function isDesktopNotificationSupported(platform = process.platform, env = process.env): boolean {
  if (platform === 'win32' || platform === 'darwin') return true;
  if (platform === 'linux') return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  return false;
}

export function generateVapidKeys(): VapidKeyPair {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const publicKey = Buffer.concat([Buffer.from([0x04]), x, y]).toString('base64url');
  return { publicKey, privateJwk: jwk };
}

export function validatePushSubscriptionKeys(keys: { p256dh: string; auth: string }) {
  const pub = Buffer.from(keys.p256dh, 'base64url');
  const auth = Buffer.from(keys.auth, 'base64url');
  if (pub.length !== 65 || pub[0] !== 0x04) throw new UserError('浏览器推送公钥格式不正确', 400);
  if (auth.length !== 16) throw new UserError('浏览器推送鉴权密钥格式不正确', 400);
  return { pub, auth };
}

/** Signs a VAPID JWT (RFC 8292) using ES256 (P-256 + SHA-256 in IEEE-P1363 format). */
export function buildVapidHeader(endpoint: string, vapid: VapidKeyPair, subject: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const aud = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: subject })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const key = createPrivateKey({ key: vapid.privateJwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${signingInput}.${signature}, k=${vapid.publicKey}`;
}

/** Encrypts a Web Push payload according to RFC 8291 (`aes128gcm`) and RFC 8188. */
export function encryptWebPushPayload(plaintext: Buffer, p256dhBase64Url: string, authBase64Url: string): Buffer {
  const { pub: userPublicKey, auth: userAuth } = validatePushSubscriptionKeys({ p256dh: p256dhBase64Url, auth: authBase64Url });
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPublicKey = ecdh.getPublicKey(); // 65 bytes uncompressed (0x04 || x || y)
  const sharedSecret = ecdh.computeSecret(userPublicKey);
  const salt = randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), userPublicKey, serverPublicKey]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, userAuth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + serverPublicKey.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(serverPublicKey.length, 20);
  serverPublicKey.copy(header, 21);

  return Buffer.concat([header, ciphertext]);
}

export function defaultPushTransport(req: PushHttpRequest): Promise<PushHttpResponse> {
  const agent = req.proxy ? new ProxyAgent({ getProxyForUrl: () => req.proxy! }) : undefined;
  const signal = AbortSignal.timeout(15_000);
  return new Promise<PushHttpResponse>((resolve, reject) => {
    const fn = req.url.startsWith('https:') ? httpsRequest : httpRequest;
    const request = fn(req.url, {
      method: 'POST',
      agent,
      signal,
      headers: {
        ...req.headers,
        'Content-Length': String(req.body.byteLength),
        Connection: 'close',
      },
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end(req.body);
  }).finally(() => { agent?.destroy(); });
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]!);
}

function sanitizeLine(value: string, maxLen: number): string {
  const clean = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export async function defaultDesktopSender(payload: DesktopPayload): Promise<void> {
  const title = sanitizeLine(payload.title, 100) || '信屿 · 新邮件';
  const lines = payload.body.split('\n').map(line => sanitizeLine(line, 180)).filter(Boolean).slice(0, 3);
  const body = lines.join('\n') || '收到新的未读邮件';

  if (process.platform === 'win32') {
    const launchAttr = payload.url ? ` activationType="protocol" launch="${escapeXml(payload.url)}"` : '';
    const textNodes = [title, ...lines].map(line => `<text>${escapeXml(line)}</text>`).join('');
    const xml = `<toast${launchAttr}><visual><binding template="ToastGeneric">${textNodes}</binding></visual></toast>`;
    const xmlBase64 = Buffer.from(xml, 'utf8').toString('base64');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
      '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
      `$xml.LoadXml([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${xmlBase64}')))`,
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      "$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
    ].join('; ');
    try {
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      throw new UserError('发送 Windows 系统通知失败，请确认 Windows 通知中心已开启', 502);
    }
    return;
  }

  if (process.platform === 'darwin') {
    try {
      await execFileAsync('osascript', [
        '-e', 'on run argv',
        '-e', 'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e', 'end run',
        '--', title, body,
      ], { timeout: 10_000 });
    } catch {
      throw new UserError('发送 macOS 系统通知失败', 502);
    }
    return;
  }

  if (process.platform === 'linux') {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new UserError('当前无桌面显示环境（DISPLAY/WAYLAND_DISPLAY 未设置），无法发送本机桌面通知', 400);
    }
    try {
      await execFileAsync('notify-send', ['--app-name=MailIsle', '--', title, body], { timeout: 10_000 });
    } catch {
      throw new UserError('发送 Linux 桌面通知失败，请确认已安装 libnotify（notify-send）', 502);
    }
    return;
  }

  throw new UserError('当前操作系统暂不支持本机桌面通知', 400);
}

export function buildNotificationContent(
  messageIds: string[],
  previews: NewMailPreview[],
  showDetails: boolean,
): { title: string; body: string; messageId?: string; tag: string } {
  const uniqueIds = [...new Set(messageIds)];
  const count = uniqueIds.length;
  const messageId = count === 1 ? uniqueIds[0] : undefined;
  const tag = `mailisle-${uniqueIds[0] ?? 'notice'}`;

  if (showDetails && previews.length) {
    if (count === 1) {
      const first = previews[0];
      return {
        title: `信屿 · ${sanitizeLine(first.sender, 60) || '新邮件'}`,
        body: sanitizeLine(first.subject, 160) || '（无主题）',
        messageId,
        tag,
      };
    }
    const summaryLines = previews.slice(0, 3).map(item => `${sanitizeLine(item.sender, 40)}：${sanitizeLine(item.subject, 80)}`);
    return {
      title: `信屿 · 收到 ${count} 封新邮件`,
      body: summaryLines.join('\n'),
      messageId,
      tag,
    };
  }

  return {
    title: '信屿 · 新邮件',
    body: `收到 ${count} 封新的未读邮件`,
    messageId,
    tag,
  };
}

type ManagerOptions = {
  store: MailStore;
  vault: Vault;
  service: MailService;
  appUrl: string;
  proxyUrl?: () => string | undefined;
  onChange?: () => void;
  desktopSender?: DesktopSender;
  pushTransport?: PushTransport;
  coalesceMs?: number;
};

export class NotificationManager {
  private vapidCache?: VapidKeyPair;
  private recentIds: string[] = [];
  private recentSet = new Set<string>();
  private batchIds = new Set<string>();
  private batchPreviews = new Map<string, NewMailPreview>();
  private batchTimer?: ReturnType<typeof setTimeout>;
  private started = false;
  private listener?: (event: { type: string } & Partial<NewMailEvent>) => void;
  private desktopSender: DesktopSender;
  private pushTransport: PushTransport;
  private coalesceMs: number;

  constructor(private options: ManagerOptions) {
    this.desktopSender = options.desktopSender ?? defaultDesktopSender;
    this.pushTransport = options.pushTransport ?? defaultPushTransport;
    this.coalesceMs = options.coalesceMs ?? 450;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.listener = event => {
      if (event.type !== 'new-mail' || !event.messageIds?.length) return;
      this.enqueueNewMail(event.messageIds, event.previews ?? []);
    };
    this.options.service.events.on('update', this.listener);
  }

  stop() {
    this.started = false;
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (this.listener) {
      this.options.service.events.off('update', this.listener);
      this.listener = undefined;
    }
  }

  settings(): NotificationSettings {
    const raw = this.options.store.getSetting(SETTINGS_KEY);
    if (!raw) return defaultNotificationSettings;
    try {
      const parsed = notificationSettingsSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : defaultNotificationSettings;
    } catch {
      return defaultNotificationSettings;
    }
  }

  saveSettings(input: NotificationSettings): NotificationStatus {
    const next = notificationSettingsSchema.parse(input);
    this.options.store.setSetting(SETTINGS_KEY, JSON.stringify(next));
    this.options.onChange?.();
    return this.status();
  }

  vapid(): VapidKeyPair {
    if (this.vapidCache) return this.vapidCache;
    const encrypted = this.options.store.getSetting(VAPID_KEY);
    if (encrypted) {
      this.vapidCache = this.options.vault.decrypt<VapidKeyPair>(encrypted);
      return this.vapidCache;
    }
    const generated = generateVapidKeys();
    this.options.store.setSetting(VAPID_KEY, this.options.vault.encrypt(generated));
    this.vapidCache = generated;
    return generated;
  }

  status(): NotificationStatus {
    const current = this.settings();
    return {
      ...current,
      desktopSupported: isDesktopNotificationSupported(),
      platform: process.platform,
      vapidPublicKey: this.vapid().publicKey,
      pushSubscriptionCount: this.options.store.pushSubscriptions().length,
    };
  }

  subscribe(input: PushSubscriptionInput, userAgent = ''): NotificationStatus {
    validatePushSubscriptionKeys(input.keys);
    this.options.store.savePushSubscription(input.endpoint, input.keys.p256dh, input.keys.auth, userAgent);
    this.options.onChange?.();
    return this.status();
  }

  unsubscribe(endpoint: string): NotificationStatus {
    this.options.store.deletePushSubscription(endpoint);
    this.options.onChange?.();
    return this.status();
  }

  async sendTest(channel: 'desktop' | 'webpush'): Promise<{ sent: number; removed: number; failed: number }> {
    const current = this.settings();
    const title = '信屿 MailIsle · 测试通知';
    const body = current.showDetails ? '发件人：测试发件人 · 收到新邮件时将在此弹出提醒' : '收到 1 封新的未读邮件（测试）';
    if (channel === 'desktop') {
      await this.desktopSender({ title, body, url: this.options.appUrl });
      return { sent: 1, removed: 0, failed: 0 };
    }
    const subs = this.options.store.pushSubscriptions();
    if (!subs.length) throw new UserError('当前没有已订阅的浏览器，请先在下方启用后台 Web 推送', 400);
    const result = await this.dispatchWebPush({
      title,
      body,
      tag: `mailisle-test-${Date.now()}`,
      url: '/',
    }, current.useGlobalProxy);
    if (result.sent === 0) {
      throw new UserError('Web 推送发送失败，请检查网络连接或开启“Web 推送使用全局代理”', 502);
    }
    return result;
  }

  enqueueNewMail(messageIds: string[], previews: NewMailPreview[] = []) {
    for (const id of messageIds) {
      if (this.recentSet.has(id)) continue;
      this.batchIds.add(id);
    }
    for (const item of previews) {
      if (!this.recentSet.has(item.id)) this.batchPreviews.set(item.id, item);
    }
    if (!this.batchIds.size || this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      void this.flushBatch();
    }, this.coalesceMs);
    this.batchTimer.unref();
  }

  async flushBatch(): Promise<void> {
    if (!this.batchIds.size) return;
    const ids = [...this.batchIds];
    const previews = ids.map(id => this.batchPreviews.get(id)).filter((item): item is NewMailPreview => Boolean(item));
    this.batchIds.clear();
    this.batchPreviews.clear();

    for (const id of ids) {
      if (!this.recentSet.has(id)) {
        this.recentSet.add(id);
        this.recentIds.push(id);
      }
    }
    while (this.recentIds.length > 500) {
      const removed = this.recentIds.shift()!;
      this.recentSet.delete(removed);
    }

    const current = this.settings();
    const content = buildNotificationContent(ids, previews, current.showDetails);
    const tasks: Promise<unknown>[] = [];

    if (current.desktopEnabled && isDesktopNotificationSupported()) {
      const url = content.messageId ? `${this.options.appUrl.replace(/\/+$/, '')}/#mail=${content.messageId}` : this.options.appUrl;
      tasks.push(
        this.desktopSender({ title: content.title, body: content.body, url }).catch(error => {
          console.warn('本机桌面通知发送失败', error instanceof Error ? error.message : String(error));
        }),
      );
    }

    if (current.webPushEnabled) {
      const subs = this.options.store.pushSubscriptions();
      if (subs.length) {
        tasks.push(
          this.dispatchWebPush({
            title: content.title,
            body: content.body,
            messageId: content.messageId,
            tag: content.tag,
            url: content.messageId ? `/#mail=${content.messageId}` : '/',
          }, current.useGlobalProxy).catch(error => {
            console.warn('Web 推送发送失败', error instanceof Error ? error.message : String(error));
          }),
        );
      }
    }

    await Promise.allSettled(tasks);
  }

  private async dispatchWebPush(payload: WebPushPayload, useGlobalProxy: boolean): Promise<{ sent: number; removed: number; failed: number }> {
    const subs = this.options.store.pushSubscriptions();
    if (!subs.length) return { sent: 0, removed: 0, failed: 0 };
    const vapid = this.vapid();
    const subject = this.options.appUrl.startsWith('https://') ? this.options.appUrl : PROJECT_URL;
    const proxy = useGlobalProxy ? this.options.proxyUrl?.() : undefined;
    const rawPayload = Buffer.from(JSON.stringify(payload), 'utf8');

    let sent = 0;
    let removed = 0;
    let failed = 0;

    await Promise.all(subs.map(async sub => {
      try {
        const body = encryptWebPushPayload(rawPayload, sub.p256dh, sub.auth);
        const authHeader = buildVapidHeader(sub.endpoint, vapid, subject);
        const response = await this.pushTransport({
          url: sub.endpoint,
          headers: {
            Authorization: authHeader,
            'Content-Type': 'application/octet-stream',
            'Content-Encoding': 'aes128gcm',
            TTL: '86400',
            Urgency: 'normal',
          },
          body,
          proxy,
        });
        if (response.status >= 200 && response.status < 300) {
          sent++;
        } else if (response.status === 404 || response.status === 410) {
          this.options.store.deletePushSubscription(sub.endpoint);
          removed++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }));

    if (removed > 0) this.options.onChange?.();
    return { sent, removed, failed };
  }
}
