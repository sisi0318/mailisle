import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { ProxyAgent } from 'proxy-agent';
import { convert } from 'html-to-text';
import type { MailStore } from '@mail/db';
import type {
  Address,
  AgentlyAlias,
  AgentlyComplete,
  AgentlyProgress,
  AgentlyStart,
  Cursor,
  FlagUpdate,
  Folder,
  FolderRole,
  MailMetadata,
  MoveReceipt,
  SendInput,
} from '@mail/shared';
import type { MailAdapter, SyncSink } from './adapter';
import type { Vault } from './crypto';
import { UserError } from './errors';
import { escapeHtml, renderOutgoingHtml } from './mail-render';
import type { AccountConfig, AgentlyCredentials, OAuthManager } from './oauth';
import type { OutgoingAttachment } from './uploads';

export const AGENTLY_APP_ID = 'cli_002e8cd1a17d488f';
export const AGENTLY_CLI_VERSION = '1.0.5';
const AGENTLY_OS = process.platform === 'win32' ? 'windows' : process.platform;
const AGENTLY_ARCH = process.arch === 'x64' ? 'amd64' : process.arch;
export const AGENTLY_USER_AGENT = `agently-cli/${AGENTLY_CLI_VERSION} (${AGENTLY_OS}/${AGENTLY_ARCH})`;
export const AGENTLY_DEFAULT_ENDPOINTS = {
  authBase: 'https://auth.agent.qq.com',
  apiBase: 'https://api.agent.qq.com',
};
export type AgentlyEndpoints = typeof AGENTLY_DEFAULT_ENDPOINTS;

export type AgentlyHttpRequest = {
  url: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  proxy?: string;
  signal?: AbortSignal;
};
export type AgentlyHttpResponse = { status: number; headers: Record<string, string>; text: string };
export type AgentlyTransport = (req: AgentlyHttpRequest) => Promise<AgentlyHttpResponse>;

export type AgentlyRateLimitOptions = { maxPerWindow: number; windowMs: number };

const AGENTLY_FOLDERS: { path: string; name: string; role: FolderRole; delimiter: null }[] = [
  { path: 'inbox', name: '收件箱', role: 'inbox', delimiter: null },
  { path: 'sent', name: '已发送', role: 'sent', delimiter: null },
  { path: 'trash', name: '已删除', role: 'trash', delimiter: null },
  { path: 'spam', name: '垃圾邮件', role: 'junk', delimiter: null },
];
const MAX_LIST_PAGES = 20;
const LIST_PAGE_SIZE = 50;
const MAX_RESPONSE_BYTES = 40 * 1024 * 1024;

export function defaultAgentlyTransport(req: AgentlyHttpRequest): Promise<AgentlyHttpResponse> {
  const agent = req.proxy ? new ProxyAgent({ getProxyForUrl: () => req.proxy! }) : undefined;
  const timeout = AbortSignal.timeout(25_000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  const bodyBuffer = req.body !== undefined ? Buffer.from(req.body, 'utf8') : undefined;
  return new Promise<AgentlyHttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const fn = req.url.startsWith('https:') ? httpsRequest : httpRequest;
    const request = fn(req.url, {
      method: req.method,
      agent,
      signal,
      headers: {
        'User-Agent': AGENTLY_USER_AGENT,
        Accept: 'application/json',
        Connection: 'close',
        // Explicit Content-Length avoids Transfer-Encoding: chunked, which Tencent's gateway rejects with HTTP 412.
        ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.byteLength) } : {}),
        ...req.headers,
      },
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          response.destroy(new UserError('Agent 邮箱响应内容过大', 502));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', err => finish(() => reject(err)));
      response.on('aborted', () => finish(() => reject(new UserError('QQ Agent 邮箱连接意外中断，请重试', 502))));
      response.on('end', () => {
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === 'string') headers[key.toLowerCase()] = value;
          else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(', ');
        }
        let raw = Buffer.concat(chunks);
        try {
          const enc = (headers['content-encoding'] ?? '').toLowerCase();
          if (enc === 'gzip' || enc === 'x-gzip') raw = gunzipSync(raw);
          else if (enc === 'br') raw = brotliDecompressSync(raw);
          else if (enc === 'deflate') raw = inflateSync(raw);
        } catch { /* Fall back to raw bytes if server sent an invalid encoding header. */ }
        finish(() => resolve({ status: response.statusCode ?? 0, headers, text: raw.toString('utf8') }));
      });
    });
    const onAbort = () => {
      request.destroy();
      finish(() => {
        if (req.signal?.aborted) reject(req.signal.reason ?? new UserError('请求已取消', 409));
        else reject(new UserError('连接 QQ Agent 邮箱超时，请稍后重试', 502));
      });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    request.on('error', error => {
      finish(() => {
        if (req.signal?.aborted) reject(req.signal.reason ?? error);
        else if (timeout.aborted) reject(new UserError('连接 QQ Agent 邮箱超时，请稍后重试', 502));
        else reject(new UserError('无法连接 QQ Agent 邮箱服务器，请检查网络或代理设置', 502));
      });
    });
    request.end(bodyBuffer);
  }).finally(() => { agent?.destroy(); });
}

function parseJsonObject(text: string, status?: number): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new UserError(status ? `QQ Agent 邮箱返回了无法识别的响应（HTTP ${status}）` : 'QQ Agent 邮箱返回了无法识别的响应', 502);
}

function extractApiError(status: number, body: Record<string, unknown>, retryAfter?: string): UserError {
  if (status === 401) return new UserError('QQ Agent 邮箱授权已过期，请在邮箱设置中重新授权', 502);
  if (status === 429) {
    const wait = retryAfter ? `（建议 ${retryAfter} 秒后重试）` : '';
    return new UserError(`QQ Agent 邮箱触发限频，请稍后重试${wait}`, 429);
  }
  const errObj = body.error && typeof body.error === 'object' ? (body.error as Record<string, unknown>) : undefined;
  const message = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
  if (status === 404) return new UserError('邮件或附件已不存在', 404);
  if (status >= 400 && status < 500) {
    return new UserError(message && message.length <= 200 ? `QQ Agent 邮箱拒绝了请求：${message}` : 'QQ Agent 邮箱拒绝了此操作', 400);
  }
  return new UserError('QQ Agent 邮箱服务暂时不可用，请稍后重试', 502);
}

/** Deterministic positive 31-bit UID derived from a remote message_id. */
export function messageIdToUid(messageId: string, used?: Set<number>): number {
  const hash = createHash('sha256').update(messageId).digest();
  let uid = (hash.readUInt32BE(0) & 0x7fffffff) || 1;
  if (uid >= 0x7fffffff) uid = 1;
  if (used) {
    while (used.has(uid)) uid = uid >= 0x7ffffffe ? 1 : uid + 1;
    used.add(uid);
  }
  return uid;
}

class SlidingRateLimiter {
  private timestamps: number[] = [];
  private tail: Promise<void> = Promise.resolve();
  constructor(private options: AgentlyRateLimitOptions) {}

  acquire(signal?: AbortSignal): Promise<void> {
    const run = this.tail.catch(() => undefined).then(async () => {
      signal?.throwIfAborted();
      if (this.options.maxPerWindow <= 0 || this.options.windowMs <= 0) return;
      for (;;) {
        const now = Date.now();
        this.timestamps = this.timestamps.filter(ts => now - ts < this.options.windowMs);
        if (this.timestamps.length < this.options.maxPerWindow) {
          this.timestamps.push(now);
          return;
        }
        const waitMs = Math.max(50, this.options.windowMs - (now - this.timestamps[0]) + 50);
        await sleepAbortable(waitMs, signal);
      }
    });
    this.tail = run;
    return run;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type RawMeResponse = {
  data?: {
    aliases?: { alias_id?: string; email?: string; name?: string; is_primary?: boolean }[];
  };
};

type RawMessageSummary = {
  message_id?: string;
  dir?: { dir_id?: number; dir_name?: string };
  from?: { email?: string; name?: string };
  to?: { email?: string; name?: string }[];
  subject?: string;
  snippet?: string;
  is_read?: boolean;
  has_attachments?: boolean;
  created_at?: string;
  rfc_message_id?: string;
};

type RawAttachmentMeta = {
  attachment_id?: string;
  filename?: string;
  content_type?: string;
  size?: string | number;
  download_url?: string;
};

type RawMessageDetail = RawMessageSummary & {
  cc?: { email?: string; name?: string }[];
  body?: string;
  body_format?: string;
  attachments?: RawAttachmentMeta[];
  in_reply_to?: string;
  references?: string[];
};

export async function fetchAgentlyAliases(
  accessToken: string,
  proxy?: string,
  signal?: AbortSignal,
  endpoints: AgentlyEndpoints = AGENTLY_DEFAULT_ENDPOINTS,
  transport: AgentlyTransport = defaultAgentlyTransport,
): Promise<AgentlyAlias[]> {
  const response = await transport({
    url: `${endpoints.apiBase}/v1/me`,
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    proxy,
    signal,
  });
  const body = parseJsonObject(response.text, response.status);
  if (response.status !== 200) throw extractApiError(response.status, body, response.headers['retry-after']);
  const aliases = ((body as RawMeResponse).data?.aliases ?? [])
    .filter(item => typeof item.alias_id === 'string' && typeof item.email === 'string' && item.alias_id && item.email)
    .map(item => ({
      aliasId: item.alias_id!,
      email: item.email!,
      name: (item.name ?? '').trim() || item.email!.split('@')[0],
      isPrimary: !!item.is_primary,
    }));
  if (!aliases.length) throw new UserError('此 QQ Agent 账号下没有可用的邮箱别名', 400);
  return aliases;
}

export async function refreshAgentlyToken(
  credentials: AgentlyCredentials,
  proxy?: string,
  signal?: AbortSignal,
  endpoints: AgentlyEndpoints = AGENTLY_DEFAULT_ENDPOINTS,
  transport: AgentlyTransport = defaultAgentlyTransport,
): Promise<AgentlyCredentials> {
  const params = new URLSearchParams({
    client_id: credentials.appId || AGENTLY_APP_ID,
    grant_type: 'refresh_token',
    refresh_token: credentials.refreshToken,
  });
  const response = await transport({
    url: `${endpoints.authBase}/oauth/token`,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    proxy,
    signal,
  });
  const body = parseJsonObject(response.text, response.status);
  if (response.status !== 200 || typeof body.access_token !== 'string' || !body.access_token) {
    throw new UserError('QQ Agent 邮箱授权已失效，请在邮箱设置中重新授权', 502);
  }
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : 3600;
  return {
    ...credentials,
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : credentials.refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export class AgentlyTokenManager {
  private refreshing = new Map<string, { work: Promise<string>; signal?: AbortSignal }>();
  constructor(
    private store: MailStore,
    private vault: Vault,
    private oauth: OAuthManager,
    private endpoints: AgentlyEndpoints = AGENTLY_DEFAULT_ENDPOINTS,
    private transport: AgentlyTransport = defaultAgentlyTransport,
  ) {}

  accessToken(config: AccountConfig, accountId?: string, forceRefresh = false, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const proxy = this.oauth.proxies.resolve(config);
    if (!accountId) return this.refresh(config, undefined, proxy, forceRefresh, signal);
    const pending = this.refreshing.get(accountId);
    if (pending && !pending.signal?.aborted) return pending.work;
    const account = this.store.account(accountId);
    const latest = account ? this.vault.decrypt<AccountConfig>(account.encryptedConfig) : config;
    const work = this.refresh(latest, accountId, proxy, forceRefresh, signal).finally(() => {
      if (this.refreshing.get(accountId)?.work === work) this.refreshing.delete(accountId);
    });
    this.refreshing.set(accountId, { work, signal });
    return work;
  }

  private async refresh(config: AccountConfig, accountId: string | undefined, proxy: string | undefined, forceRefresh: boolean, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const creds = config.agently;
    if (!creds) throw new UserError('此邮箱未配置 QQ Agent 授权，请重新连接', 400);
    if (!forceRefresh && creds.expiresAt > Date.now() + 60_000) return creds.accessToken;
    const startedRefreshToken = creds.refreshToken;
    const updated = await refreshAgentlyToken(creds, proxy, signal, this.endpoints, this.transport);
    signal?.throwIfAborted();
    if (accountId) {
      const row = this.store.account(accountId);
      if (row) {
        const current = this.vault.decrypt<AccountConfig>(row.encryptedConfig);
        if (current.agently?.refreshToken === startedRefreshToken) {
          current.agently = updated;
          this.store.updateAccountCredentials(accountId, this.vault.encrypt(current));
        }
      }
    }
    return updated.accessToken;
  }
}

type DeviceSession = AgentlyProgress & {
  owner: string;
  input: AgentlyStart;
  proxy?: string;
  pollUrl: string;
  lastPollAt: number;
  polling?: Promise<void>;
  credentials?: Omit<AgentlyCredentials, 'aliasId'>;
  timer: ReturnType<typeof setTimeout>;
};

export class AgentlyAuthFlow {
  private sessions = new Map<string, DeviceSession>();
  constructor(
    private oauth: OAuthManager,
    private endpoints: AgentlyEndpoints = AGENTLY_DEFAULT_ENDPOINTS,
    private transport: AgentlyTransport = defaultAgentlyTransport,
  ) {}

  async start(owner: string, input: AgentlyStart): Promise<AgentlyProgress> {
    for (const session of this.sessions.values()) if (session.owner === owner) this.remove(session);
    const old = input.accountId ? this.oauth.accountConfig(input.accountId) : undefined;
    const preparedProxy = this.oauth.proxies.prepare(input, old);
    const proxy = this.oauth.proxies.resolve(preparedProxy);
    const response = await this.transport({
      url: `${this.endpoints.authBase}/oauth/device?func=1`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: AGENTLY_APP_ID,
        cli_hostname: hostname().slice(0, 64) || 'mailisle',
        cli_ua: AGENTLY_USER_AGENT,
        cli_version: AGENTLY_CLI_VERSION,
      }),
      proxy,
    });
    const body = parseJsonObject(response.text, response.status);
    const browserUrl = typeof body.browser_url === 'string' ? body.browser_url : '';
    const pollUrl = typeof body.poll_url === 'string' ? body.poll_url : '';
    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 600;
    if (response.status !== 200 || !browserUrl || !pollUrl) {
      throw new UserError('无法发起 QQ Agent 邮箱设备授权，请稍后重试', 502);
    }
    const parsedPoll = new URL(pollUrl);
    const expectedAuth = new URL(this.endpoints.authBase);
    if (parsedPoll.origin !== expectedAuth.origin) {
      throw new UserError('QQ Agent 邮箱返回了无效的授权轮询地址', 502);
    }

    const id = randomUUID();
    const lifetimeMs = Math.min(expiresIn * 1000, 15 * 60_000);
    const session: DeviceSession = {
      id,
      owner,
      input: { ...input, ...preparedProxy },
      proxy,
      pollUrl,
      lastPollAt: 0,
      status: 'waiting',
      expiresAt: Date.now() + lifetimeMs,
      authorizationUrl: browserUrl,
      inputCode: typeof body.input_code === 'string' ? body.input_code : undefined,
      timer: setTimeout(() => this.remove(session), lifetimeMs),
    };
    session.timer.unref();
    this.sessions.set(id, session);
    return this.progress(session);
  }

  async status(id: string, owner: string): Promise<AgentlyProgress> {
    const session = this.session(id, owner);
    if (session.status === 'waiting') {
      if (session.expiresAt <= Date.now()) {
        session.status = 'error';
        session.error = '本次授权已超时，请重新发起';
      } else if (!session.polling && Date.now() - session.lastPollAt >= 1_500) {
        session.lastPollAt = Date.now();
        session.polling = this.pollOnce(session).finally(() => { session.polling = undefined; });
        await session.polling;
      } else if (session.polling) {
        await session.polling;
      }
    }
    return this.progress(session);
  }

  async finish(
    id: string,
    owner: string,
    opts: AgentlyComplete,
    save: (config: AccountConfig, accountId?: string) => Promise<string>,
  ): Promise<AgentlyProgress> {
    const session = this.session(id, owner);
    if (session.status === 'complete') return this.progress(session);
    if (session.status !== 'ready' || !session.credentials || !session.aliases?.length) {
      throw new UserError('请先在浏览器中完成 QQ Agent 邮箱授权', 400);
    }
    const existing = session.input.accountId ? this.oauth.accountConfig(session.input.accountId) : undefined;
    const alias = (opts.aliasId ? session.aliases.find(item => item.aliasId === opts.aliasId) : undefined)
      ?? (existing?.agently?.aliasId ? session.aliases.find(item => item.aliasId === existing.agently!.aliasId) : undefined)
      ?? (existing?.email ? session.aliases.find(item => item.email.toLowerCase() === existing.email.toLowerCase()) : undefined)
      ?? session.aliases.find(item => item.isPrimary)
      ?? session.aliases[0];
    if (!alias) throw new UserError('所选邮箱别名不可用', 400);

    const displayName = (opts.name || session.input.name || existing?.name || alias.name || alias.email).trim().slice(0, 100);
    const config: AccountConfig = {
      protocol: 'agently',
      name: displayName,
      email: alias.email,
      receiveEnabled: session.input.receiveEnabled,
      sendEnabled: session.input.sendEnabled,
      imap: { host: 'api.agent.qq.com', port: 443, security: 'tls', user: alias.email },
      smtp: { host: 'api.agent.qq.com', port: 443, security: 'tls', user: alias.email },
      sentCopy: 'server',
      proxyMode: session.input.proxyMode,
      proxy: session.input.proxy || undefined,
      agently: {
        ...session.credentials,
        aliasId: alias.aliasId,
      },
    };
    session.status = 'saving';
    session.error = undefined;
    try {
      session.accountId = await save(config, session.input.accountId);
      session.status = 'complete';
      session.credentials = undefined;
    } catch (error) {
      session.status = 'ready';
      throw error;
    }
    return this.progress(session);
  }

  cancel(id: string, owner: string) {
    const session = this.sessions.get(id);
    if (session && session.owner === owner) this.remove(session);
  }
  cancelOwner(owner: string) {
    for (const session of this.sessions.values()) if (session.owner === owner) this.remove(session);
  }
  close() {
    for (const session of this.sessions.values()) this.remove(session);
  }

  private async pollOnce(session: DeviceSession) {
    try {
      const response = await this.transport({ url: session.pollUrl, method: 'GET', proxy: session.proxy });
      const body = parseJsonObject(response.text, response.status);
      const status = typeof body.status === 'string' ? body.status.toLowerCase() : '';
      if (status === 'authorized' && typeof body.access_token === 'string' && typeof body.refresh_token === 'string') {
        const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
        const appId = typeof body.app_id === 'string' && body.app_id ? body.app_id : AGENTLY_APP_ID;
        const aliases = await fetchAgentlyAliases(body.access_token, session.proxy, undefined, this.endpoints, this.transport);
        session.credentials = {
          appId,
          accessToken: body.access_token,
          refreshToken: body.refresh_token,
          expiresAt: Date.now() + expiresIn * 1000,
        };
        session.aliases = aliases;
        session.status = 'ready';
        session.error = undefined;
      } else if (status === 'expired' || status === 'denied' || status === 'rejected' || status === 'cancelled') {
        session.status = 'error';
        session.error = status === 'expired' ? '授权链接已过期，请重新发起' : '授权已被取消或拒绝';
      }
    } catch (error) {
      // Transient polling errors stay retryable while the session is still open unless fatal.
      if (error instanceof UserError && error.status === 400) {
        session.status = 'error';
        session.error = error.message;
      }
    }
  }

  private session(id: string, owner: string): DeviceSession {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) throw new UserError('授权会话不存在或已过期，请重新发起', 404);
    return session;
  }

  private progress(session: DeviceSession): AgentlyProgress {
    return {
      id: session.id,
      status: session.status,
      expiresAt: session.expiresAt,
      authorizationUrl: session.authorizationUrl,
      inputCode: session.inputCode,
      aliases: session.aliases,
      error: session.error,
      accountId: session.accountId,
    };
  }

  private remove(session: DeviceSession) {
    clearTimeout(session.timer);
    session.credentials = undefined;
    this.sessions.delete(session.id);
  }
}

export type AgentlyAdapterHooks = {
  accessToken: (forceRefresh?: boolean) => Promise<string>;
  resolveRemoteId?: (folderId: string, uid: number) => string | undefined;
  onSnippet?: (remoteId: string, snippet: string) => void;
  endpoints?: AgentlyEndpoints;
  transport?: AgentlyTransport;
  rateLimit?: AgentlyRateLimitOptions;
};

export class AgentlyAdapter implements MailAdapter {
  private closed = false;
  private verified = false;
  private lifetime = new AbortController();
  private uidToRemoteId = new Map<string, string>();
  private syncLimiter: SlidingRateLimiter;
  private endpoints: AgentlyEndpoints;
  private transport: AgentlyTransport;

  constructor(private config: AccountConfig, private hooks: AgentlyAdapterHooks, signal?: AbortSignal) {
    this.endpoints = hooks.endpoints ?? AGENTLY_DEFAULT_ENDPOINTS;
    this.transport = hooks.transport ?? defaultAgentlyTransport;
    // Cap background sync at 5 req/min so foreground user actions (send/read/delete) always have quota headroom
    // within Agently's 10 req/min limit and never block behind a 60s sync sleep.
    this.syncLimiter = new SlidingRateLimiter(hooks.rateLimit ?? { maxPerWindow: 5, windowMs: 60_000 });
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    if (combined.aborted) void this.close();
    else combined.addEventListener('abort', () => { void this.close(); }, { once: true });
  }

  private get aliasId(): string {
    const id = this.config.agently?.aliasId;
    if (!id) throw new UserError('QQ Agent 邮箱缺少 aliasId，请重新授权', 400);
    return id;
  }

  async connect() {
    if (this.closed) throw new Error('邮箱连接已关闭');
    await this.hooks.accessToken(false);
  }

  async verifySmtp() {
    if (this.closed) throw new Error('邮箱连接已关闭');
    const res = await this.apiJson('GET', '/v1/me');
    if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
  }

  async listFolders() {
    // Verify the token and alias once per adapter lifecycle; Agently's four folders are fixed.
    if (!this.verified) {
      const res = await this.apiJson('GET', '/v1/me', undefined, 'interactive');
      if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
      this.verified = true;
    }
    return AGENTLY_FOLDERS;
  }

  async sync(folder: Folder, sink: SyncSink): Promise<{ cursor: Cursor; uids: number[] }> {
    const dir = folder.path || 'inbox';
    const uidValidity = `agently:${this.aliasId}:${dir}`;
    sink.begin(uidValidity);
    const known = new Set(folder.uidValidity === uidValidity ? sink.knownUids : []);
    const usedUids = new Set<number>();
    const allUids: number[] = [];
    let cursorParam = '';

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      if (this.closed) throw new Error('邮箱连接已关闭');
      const query = new URLSearchParams({ dir, limit: String(LIST_PAGE_SIZE) });
      if (cursorParam) query.set('cursor', cursorParam);
      const res = await this.apiJson('GET', `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages?${query}`, undefined, 'sync');
      if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);

      const items = Array.isArray(res.body.data) ? (res.body.data as RawMessageSummary[]) : [];
      const newRecords: MailMetadata[] = [];
      const flagUpdates: { uid: number; flags: string[] }[] = [];

      for (const item of items) {
        const remoteId = item.message_id;
        if (!remoteId) continue;
        const uid = messageIdToUid(remoteId, usedUids);
        this.uidToRemoteId.set(`${folder.id}:${uid}`, remoteId);
        allUids.push(uid);
        const flags = item.is_read ? ['\\Seen'] : [];

        if (!known.has(uid)) {
          newRecords.push({
            uid,
            remoteId,
            providerThreadId: null,
            messageId: item.rfc_message_id || remoteId,
            references: [],
            subject: item.subject ?? '',
            from: item.from?.email ? [{ name: item.from.name ?? '', address: item.from.email }] : [],
            to: (item.to ?? []).filter(addr => addr.email).map(addr => ({ name: addr.name ?? '', address: addr.email! })),
            replyTo: [],
            date: Date.parse(item.created_at ?? '') || 0,
            flags,
          });
        } else {
          flagUpdates.push({ uid, flags });
        }
      }

      if (newRecords.length) sink.messages(newRecords);
      if (flagUpdates.length) sink.flags(flagUpdates);
      for (const item of items) {
        if (item.message_id && item.snippet) this.hooks.onSnippet?.(item.message_id, item.snippet);
      }

      const pagination = res.body.pagination as { next_cursor?: string; has_more?: boolean } | undefined;
      if (!pagination?.has_more || !pagination.next_cursor) break;
      cursorParam = pagination.next_cursor;
    }

    const maxUid = allUids.reduce((max, uid) => (uid > max ? uid : max), 0);
    return { cursor: { uidValidity, uidNext: maxUid + 1, modseq: null }, uids: allUids };
  }

  async source(folder: Folder, uid: number): Promise<Buffer> {
    const remoteId = this.requireRemoteId(folder.id, uid);
    const res = await this.apiJson('GET', `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}`);
    if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
    const detail = (res.body.data ?? {}) as RawMessageDetail;

    const downloaded: { filename: string; content: Buffer; contentType: string }[] = [];
    const cloudLinks: { filename: string; url: string; size?: string | number }[] = [];
    for (const att of detail.attachments ?? []) {
      if (att.attachment_id) {
        const attRes = await this.apiJson(
          'GET',
          `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}/attachments/${encodeURIComponent(att.attachment_id)}`,
        );
        if (attRes.status === 200 && typeof attRes.body.content === 'string') {
          downloaded.push({
            filename: (typeof attRes.body.filename === 'string' && attRes.body.filename) || att.filename || 'attachment',
            contentType: (typeof attRes.body.content_type === 'string' && attRes.body.content_type) || att.content_type || 'application/octet-stream',
            content: Buffer.from(attRes.body.content, 'base64'),
          });
        }
      } else if (att.download_url) {
        cloudLinks.push({ filename: att.filename || '超大附件', url: att.download_url, size: att.size });
      }
    }

    const isHtml = (detail.body_format ?? '').toUpperCase() === 'HTML';
    const rawBody = detail.body ?? '';
    const linkHtml = cloudLinks.length
      ? `<hr><p><strong>超大附件下载链接：</strong></p><ul>${cloudLinks.map(item => `<li><a href="${escapeHtml(item.url)}" rel="noopener noreferrer">${escapeHtml(item.filename)}</a></li>`).join('')}</ul>`
      : '';
    const linkText = cloudLinks.length
      ? `\n\n超大附件下载链接：\n${cloudLinks.map(item => `- ${item.filename}: ${item.url}`).join('\n')}`
      : '';

    const html = isHtml ? `${rawBody}${linkHtml}` : (linkHtml ? `<p>${escapeHtml(rawBody).replace(/\n/g, '<br>')}</p>${linkHtml}` : undefined);
    const text = isHtml ? `${convert(rawBody, { wordwrap: false })}${linkText}` : `${rawBody}${linkText}`;

    const message = new MailComposer({
      from: detail.from?.email ? { name: detail.from.name ?? '', address: detail.from.email } : undefined,
      to: (detail.to ?? []).filter(a => a.email).map(a => ({ name: a.name ?? '', address: a.email! })),
      cc: (detail.cc ?? []).filter(a => a.email).map(a => ({ name: a.name ?? '', address: a.email! })),
      subject: detail.subject ?? '',
      date: detail.created_at ? new Date(detail.created_at) : undefined,
      messageId: detail.rfc_message_id || undefined,
      inReplyTo: detail.in_reply_to || undefined,
      references: detail.references?.length ? detail.references : undefined,
      text,
      html,
      attachments: downloaded,
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile();

    return message.build();
  }

  async bodyText(folder: Folder, uid: number): Promise<string> {
    const remoteId = this.requireRemoteId(folder.id, uid);
    const res = await this.apiJson('GET', `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}`);
    if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
    const detail = (res.body.data ?? {}) as RawMessageDetail;
    const rawBody = detail.body ?? '';
    return (detail.body_format ?? '').toUpperCase() === 'HTML' ? convert(rawBody, { wordwrap: false }) : rawBody;
  }

  async copyRecipients(folder: Folder, uid: number): Promise<Address[]> {
    const remoteId = this.requireRemoteId(folder.id, uid);
    const res = await this.apiJson('GET', `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}`);
    if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
    const detail = (res.body.data ?? {}) as RawMessageDetail;
    return (detail.cc ?? []).filter(a => a.email).map(a => ({ name: a.name ?? '', address: a.email! }));
  }

  async flags(folder: Folder, uid: number, update: FlagUpdate): Promise<void> {
    if (update.starred !== undefined) {
      throw new UserError('QQ Agent 邮箱接口暂不支持星标操作', 400);
    }
    if (update.seen === false) {
      throw new UserError('QQ Agent 邮箱接口暂不支持标为未读', 400);
    }
    if (update.seen === true) {
      // Reading a message marks it as read on Agently servers.
      const remoteId = this.requireRemoteId(folder.id, uid);
      const res = await this.apiJson('GET', `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}`);
      if (res.status !== 200) throw extractApiError(res.status, res.body, res.headers['retry-after']);
    }
  }

  async markAllRead(): Promise<{ uidValidity: string; uidNext: number }> {
    throw new UserError('QQ Agent 邮箱接口暂不支持批量全部标为已读', 400);
  }

  async createFolder(): Promise<string> {
    throw new UserError('QQ Agent 邮箱暂不支持新建自定义文件夹', 400);
  }

  async deleteFolder(): Promise<void> {
    throw new UserError('QQ Agent 邮箱暂不支持删除文件夹', 400);
  }

  async move(folder: Folder, uid: number, destination: string): Promise<MoveReceipt> {
    if (destination !== 'trash') {
      throw new UserError('QQ Agent 邮箱接口暂仅支持删除邮件（移至已删除）', 400);
    }
    if (folder.path === 'trash') {
      throw new UserError('此邮件已在已删除文件夹中（将在 30 天后自动清理）', 400);
    }
    const remoteId = this.requireRemoteId(folder.id, uid);
    const path = `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/${encodeURIComponent(remoteId)}`;
    await this.confirmedRequest('DELETE', path, {});
    return {};
  }

  async send(input: SendInput, _sentPath?: string, attachments: OutgoingAttachment[] = []): Promise<{ messageId: string; warning?: string }> {
    const hasHtml = !!input.html?.trim();
    const payload: Record<string, unknown> = {
      to: input.to.map(email => ({ email })),
      subject: input.subject,
      body: hasHtml ? renderOutgoingHtml(input.html!) : input.text,
      body_format: hasHtml ? 'HTML' : 'PLAIN',
    };
    if (input.cc.length) payload.cc = input.cc.map(email => ({ email }));
    if (input.bcc.length) payload.bcc = input.bcc.map(email => ({ email }));
    if (attachments.length) {
      payload.attachments = attachments.map(file => ({
        filename: file.filename,
        content_type: file.mimeType,
        content: file.content.toString('base64'),
        size: file.content.length,
        sha1: createHash('sha1').update(file.content).digest('hex'),
      }));
    }
    const path = `/v1/aliases/${encodeURIComponent(this.aliasId)}/messages/send`;
    await this.confirmedRequest('POST', path, payload);
    return { messageId: '' };
  }

  async watchInbox(): Promise<() => void> {
    // Agently exposes REST polling only (10 req/min); no IDLE socket.
    return () => {};
  }

  private requireRemoteId(folderId: string, uid: number): string {
    const cached = this.uidToRemoteId.get(`${folderId}:${uid}`);
    if (cached) return cached;
    const resolved = this.hooks.resolveRemoteId?.(folderId, uid);
    if (resolved) {
      this.uidToRemoteId.set(`${folderId}:${uid}`, resolved);
      return resolved;
    }
    throw new UserError('邮件索引未找到，请同步后重试', 404);
  }

  private async confirmedRequest(method: 'POST' | 'DELETE', path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const first = await this.apiJson(method, path, Object.keys(payload).length ? payload : undefined);
    if (first.status >= 200 && first.status < 300) return first.body;
    if (first.status === 428) {
      const errObj = first.body.error as { details?: { confirmation_token?: unknown } } | undefined;
      const token = errObj?.details?.confirmation_token;
      if (typeof token !== 'string' || !token) throw extractApiError(first.status, first.body, first.headers['retry-after']);
      const second = await this.apiJson(method, path, { ...payload, confirmation_token: token });
      if (second.status >= 200 && second.status < 300) return second.body;
      throw extractApiError(second.status, second.body, second.headers['retry-after']);
    }
    throw extractApiError(first.status, first.body, first.headers['retry-after']);
  }

  private async apiJson(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    payload?: Record<string, unknown>,
    priority: 'interactive' | 'sync' = 'interactive',
  ): Promise<{ status: number; headers: Record<string, string>; body: Record<string, unknown> }> {
    const run = async (forceRefresh: boolean) => {
      if (this.closed) throw new Error('邮箱连接已关闭');
      if (priority === 'sync') await this.syncLimiter.acquire(this.lifetime.signal);
      const token = await this.hooks.accessToken(forceRefresh);
      const response = await this.transport({
        url: `${this.endpoints.apiBase}${path}`,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        proxy: this.config.proxy,
        signal: this.lifetime.signal,
      });
      return { status: response.status, headers: response.headers, body: parseJsonObject(response.text, response.status) };
    };
    const first = await run(false);
    if (first.status === 401) return run(true);
    return first;
  }
}
