import { createHash, randomBytes } from 'node:crypto';
import type { MailStore } from '@mail/db';
import { defaultSessionSettings, sessionSettingsSchema, type SessionSettings, type SessionStatus } from '@mail/shared';

export const DAY_SECONDS = 86_400;
export const SESSION_SECONDS = defaultSessionSettings.ttlDays * DAY_SECONDS;
/** RFC 6265bis caps browser cookie Max-Age at 400 days. */
export const MAX_COOKIE_SECONDS = 400 * DAY_SECONDS;
/** Minimum elapsed time before sliding refresh writes to SQLite and re-issues the cookie. */
export const SLIDING_REFRESH_INTERVAL_MS = 60 * 60 * 1000;

const SETTINGS_KEY = 'session-settings';

export type VerifiedSession =
  | { ok: false }
  | { ok: true; expiresAt: number; renewed: boolean; cookieMaxAge: number };

export class WebSessions {
  private readonly fallback: SessionSettings;

  constructor(private store: MailStore, defaults: Partial<SessionSettings> = {}, private now: () => number = Date.now) {
    this.fallback = sessionSettingsSchema.parse({ ...defaultSessionSettings, ...defaults });
  }

  settings(): SessionSettings {
    const raw = this.store.getSetting(SETTINGS_KEY);
    if (!raw) return this.fallback;
    try {
      const parsed = sessionSettingsSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : this.fallback;
    } catch {
      return this.fallback;
    }
  }

  cookieMaxAge(ttlDays = this.settings().ttlDays) {
    return Math.min(ttlDays * DAY_SECONDS, MAX_COOKIE_SECONDS);
  }

  saveSettings(input: SessionSettings, currentToken?: string): { status: SessionStatus; cookieMaxAge?: number } {
    const parsed = sessionSettingsSchema.parse(input);
    this.store.setSetting(SETTINGS_KEY, JSON.stringify(parsed));
    const renewed = currentToken ? this.renewNow(currentToken, parsed) : undefined;
    return { status: this.status(currentToken), cookieMaxAge: renewed?.cookieMaxAge };
  }

  /** Read-only check used by long-lived streams where response cookies cannot be modified. */
  authenticated(token?: string) {
    return !!token && (this.store.webSession(hash(token))?.expiresAt ?? 0) > this.now();
  }

  /** Verifies a session token and extends its expiry when sliding renewal is enabled. */
  verify(token?: string): VerifiedSession {
    if (!token) return { ok: false };
    const row = this.store.webSession(hash(token));
    const current = this.now();
    if (!row || row.expiresAt <= current) return { ok: false };
    const policy = this.settings();
    const ttlMs = policy.ttlDays * DAY_SECONDS * 1000;
    const cookieMaxAge = this.cookieMaxAge(policy.ttlDays);
    if (policy.sliding) {
      const targetExpiresAt = current + ttlMs;
      const threshold = Math.min(SLIDING_REFRESH_INTERVAL_MS, Math.floor(ttlMs / 4));
      if (targetExpiresAt - row.expiresAt >= threshold) {
        this.store.updateWebSessionExpiry(row.tokenHash, targetExpiresAt);
        return { ok: true, expiresAt: targetExpiresAt, renewed: true, cookieMaxAge };
      }
    }
    return { ok: true, expiresAt: row.expiresAt, renewed: false, cookieMaxAge };
  }

  create() {
    const policy = this.settings();
    const token = randomBytes(32).toString('hex');
    const current = this.now();
    const expiresAt = current + policy.ttlDays * DAY_SECONDS * 1000;
    this.store.addWebSession(hash(token), expiresAt, current);
    return { token, expiresAt, cookieMaxAge: this.cookieMaxAge(policy.ttlDays) };
  }

  renewNow(token?: string, policy = this.settings()) {
    if (!token) return undefined;
    const tokenHash = hash(token);
    const row = this.store.webSession(tokenHash);
    const current = this.now();
    if (!row || row.expiresAt <= current) return undefined;
    const expiresAt = current + policy.ttlDays * DAY_SECONDS * 1000;
    this.store.updateWebSessionExpiry(tokenHash, expiresAt);
    return { expiresAt, cookieMaxAge: this.cookieMaxAge(policy.ttlDays) };
  }

  status(token?: string): SessionStatus {
    const current = this.now();
    const row = token ? this.store.webSession(hash(token)) : undefined;
    return {
      ...this.settings(),
      activeCount: this.store.activeWebSessionCount(current),
      currentExpiresAt: row && row.expiresAt > current ? row.expiresAt : null,
    };
  }

  revoke(token?: string) {
    if (token) this.store.deleteWebSession(hash(token));
  }

  revokeOthers(token: string) {
    return this.store.deleteOtherWebSessions(hash(token), this.now());
  }
}

function hash(token: string) { return createHash('sha256').update(token).digest('hex'); }
