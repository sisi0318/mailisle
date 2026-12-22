import { afterEach, describe, expect, it } from 'vitest';
import { database } from '../../../tests/fixtures';
import { DAY_SECONDS, MAX_COOKIE_SECONDS, SLIDING_REFRESH_INTERVAL_MS, WebSessions } from './sessions';

describe('WebSessions', () => {
  const stores: ReturnType<typeof database>[] = [];
  const openStore = () => {
    const store = database();
    stores.push(store);
    return store;
  };
  afterEach(() => {
    while (stores.length) stores.pop()!.close();
  });

  it('respects custom default ttlDays and persists updated settings', () => {
    const store = openStore();
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const sessions = new WebSessions(store, { ttlDays: 30 }, () => now);
    expect(sessions.settings()).toEqual({ ttlDays: 30, sliding: true });

    const created = sessions.create();
    expect(created.expiresAt).toBe(now + 30 * DAY_SECONDS * 1000);
    expect(created.cookieMaxAge).toBe(30 * DAY_SECONDS);

    const saved = sessions.saveSettings({ ttlDays: 3650, sliding: true }, created.token);
    expect(saved.status.ttlDays).toBe(3650);
    expect(saved.status.currentExpiresAt).toBe(now + 3650 * DAY_SECONDS * 1000);
    // Browser cookie Max-Age stays capped at 400 days while DB expiry keeps the full 10 years.
    expect(saved.cookieMaxAge).toBe(MAX_COOKIE_SECONDS);
    expect(new WebSessions(store, { ttlDays: 7 }, () => now).settings()).toEqual({ ttlDays: 3650, sliding: true });
  });

  it('extends active sessions via sliding refresh after the interval threshold and stops when disabled', () => {
    const store = openStore();
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const sessions = new WebSessions(store, { ttlDays: 7, sliding: true }, () => now);
    const { token, expiresAt: initialExpiry } = sessions.create();

    // Under 1 hour elapsed: still valid, no redundant DB update or cookie re-issue.
    now += SLIDING_REFRESH_INTERVAL_MS - 1000;
    const early = sessions.verify(token);
    expect(early).toMatchObject({ ok: true, renewed: false, expiresAt: initialExpiry });

    // Past 1 hour elapsed: sliding refresh extends expiry and signals cookie refresh.
    now += 2000;
    const renewed = sessions.verify(token);
    expect(renewed).toMatchObject({ ok: true, renewed: true, expiresAt: now + 7 * DAY_SECONDS * 1000 });

    // Disable sliding and verify expiry is fixed.
    sessions.saveSettings({ ttlDays: 2, sliding: false }, token);
    const fixedExpiry = now + 2 * DAY_SECONDS * 1000;
    now += DAY_SECONDS * 1000;
    expect(sessions.verify(token)).toMatchObject({ ok: true, renewed: false, expiresAt: fixedExpiry });

    now = fixedExpiry + 1;
    expect(sessions.verify(token)).toEqual({ ok: false });
  });

  it('renews immediately on demand and revokes all other active sessions', () => {
    const store = openStore();
    let now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const sessions = new WebSessions(store, { ttlDays: 7, sliding: false }, () => now);
    const first = sessions.create();
    const second = sessions.create();
    const third = sessions.create();
    expect(sessions.status(first.token).activeCount).toBe(3);

    now += 10_000;
    const refreshed = sessions.renewNow(first.token);
    expect(refreshed?.expiresAt).toBe(now + 7 * DAY_SECONDS * 1000);

    const revoked = sessions.revokeOthers(first.token);
    expect(revoked).toBe(2);
    expect(sessions.authenticated(first.token)).toBe(true);
    expect(sessions.authenticated(second.token)).toBe(false);
    expect(sessions.authenticated(third.token)).toBe(false);
    expect(sessions.status(first.token).activeCount).toBe(1);
  });
});
