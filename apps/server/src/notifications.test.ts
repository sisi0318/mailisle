import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BodyCache, MailService, Vault } from '@mail/core';
import { database } from '../../../tests/fixtures';
import {
  buildNotificationContent,
  buildVapidHeader,
  encryptWebPushPayload,
  generateVapidKeys,
  NotificationManager,
  type DesktopPayload,
  type PushHttpRequest,
} from './notifications';

function decryptAes128Gcm(body: Buffer, clientEcdh: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  expect(rs).toBe(4096);
  const idlen = body.readUInt8(20);
  const serverPublicKey = body.subarray(21, 21 + idlen);
  const encrypted = body.subarray(21 + idlen);
  const ciphertext = encrypted.subarray(0, encrypted.length - 16);
  const authTag = encrypted.subarray(encrypted.length - 16);

  const clientPublicKey = clientEcdh.getPublicKey();
  const sharedSecret = clientEcdh.computeSecret(serverPublicKey);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), clientPublicKey, serverPublicKey]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Strip trailing 0x02 delimiter and any zero padding.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end);
}

describe('Web Push cryptography and NotificationManager', () => {
  let directory: string;
  let store: ReturnType<typeof database>;
  let vault: Vault;
  let service: MailService;

  beforeEach(async () => {
    await mkdir('.test-artifacts', { recursive: true });
    directory = await mkdtemp(resolve('.test-artifacts/notifications-'));
    store = database();
    vault = new Vault(Buffer.alloc(32));
    service = new MailService(store, vault, new BodyCache(directory));
  });

  afterEach(async () => {
    await service.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('encrypts Web Push payloads per RFC 8291 (aes128gcm) and signs valid ES256 VAPID JWTs', () => {
    const vapid = generateVapidKeys();
    const rawPub = Buffer.from(vapid.publicKey, 'base64url');
    expect(rawPub.length).toBe(65);
    expect(rawPub[0]).toBe(0x04);

    const header = buildVapidHeader('https://fcm.googleapis.com/fcm/send/demo-token', vapid, 'https://mail.example.com');
    const match = /^vapid t=([^,]+), k=([^\s]+)$/.exec(header);
    expect(match).not.toBeNull();
    const [jwtHeader, jwtPayload, jwtSig] = match![1].split('.');
    const parsedPayload = JSON.parse(Buffer.from(jwtPayload, 'base64url').toString('utf8')) as { aud: string; sub: string; exp: number };
    expect(parsedPayload.aud).toBe('https://fcm.googleapis.com');
    expect(parsedPayload.sub).toBe('https://mail.example.com');

    const verifyKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: vapid.privateJwk.x, y: vapid.privateJwk.y },
      format: 'jwk',
    });
    const valid = verify('sha256', Buffer.from(`${jwtHeader}.${jwtPayload}`), { key: verifyKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwtSig, 'base64url'));
    expect(valid).toBe(true);

    const browserEcdh = createECDH('prime256v1');
    browserEcdh.generateKeys();
    const authSecret = randomBytes(16);
    const plaintext = Buffer.from(JSON.stringify({ title: '信屿 · 张三', body: '周五会议纪要', messageId: 'msg-1', tag: 'mailisle-msg-1' }), 'utf8');
    const encrypted = encryptWebPushPayload(plaintext, browserEcdh.getPublicKey().toString('base64url'), authSecret.toString('base64url'));
    const decrypted = decryptAes128Gcm(encrypted, browserEcdh, authSecret);
    expect(decrypted.toString('utf8')).toBe(plaintext.toString('utf8'));
  });

  it('dispatches native desktop and Web Push notifications on new-mail, respects privacy mode, and prunes 410 subscriptions', async () => {
    const desktopCalls: DesktopPayload[] = [];
    const pushCalls: PushHttpRequest[] = [];
    const client1 = createECDH('prime256v1');
    client1.generateKeys();
    const auth1 = randomBytes(16);
    const client2 = createECDH('prime256v1');
    client2.generateKeys();
    const auth2 = randomBytes(16);

    const manager = new NotificationManager({
      store,
      vault,
      service,
      appUrl: 'http://127.0.0.1:3000',
      proxyUrl: () => 'http://127.0.0.1:7890',
      coalesceMs: 10,
      desktopSender: async payload => { desktopCalls.push(payload); },
      pushTransport: async req => {
        pushCalls.push(req);
        return req.url.includes('expired') ? { status: 410, text: 'Gone' } : { status: 201, text: '' };
      },
    });
    manager.start();

    try {
      manager.saveSettings({ desktopEnabled: true, webPushEnabled: true, showDetails: true, useGlobalProxy: true });
      manager.subscribe({
        endpoint: 'https://push.example.com/active',
        keys: { p256dh: client1.getPublicKey().toString('base64url'), auth: auth1.toString('base64url') },
      });
      manager.subscribe({
        endpoint: 'https://push.example.com/expired',
        keys: { p256dh: client2.getPublicKey().toString('base64url'), auth: auth2.toString('base64url') },
      });
      expect(manager.status().pushSubscriptionCount).toBe(2);

      const id1 = '11111111-1111-4111-8111-111111111111';
      service.events.emit('update', {
        type: 'new-mail',
        accountId: 'acc-1',
        messageIds: [id1],
        previews: [{ id: id1, sender: '王小明', subject: '季度总结请查收' }],
      });

      await vi.waitFor(() => expect(desktopCalls).toHaveLength(1));
      await vi.waitFor(() => expect(pushCalls).toHaveLength(2));

      expect(desktopCalls[0]).toEqual({
        title: '信屿 · 王小明',
        body: '季度总结请查收',
        url: `http://127.0.0.1:3000/#mail=${id1}`,
      });
      const activeReq = pushCalls.find(call => call.url === 'https://push.example.com/active')!;
      expect(activeReq.proxy).toBe('http://127.0.0.1:7890');
      expect(activeReq.headers['Content-Encoding']).toBe('aes128gcm');
      const pushed = JSON.parse(decryptAes128Gcm(activeReq.body, client1, auth1).toString('utf8')) as { title: string; body: string; messageId: string };
      expect(pushed).toMatchObject({ title: '信屿 · 王小明', body: '季度总结请查收', messageId: id1 });

      // Expired (410) subscription must be removed automatically.
      expect(manager.status().pushSubscriptionCount).toBe(1);

      // Privacy mode hides sender and subject.
      expect(buildNotificationContent([id1], [{ id: id1, sender: '王小明', subject: '机密' }], false)).toMatchObject({
        title: '信屿 · 新邮件',
        body: '收到 1 封新的未读邮件',
      });

      // Re-instantiating NotificationManager preserves the same persisted VAPID public key.
      const second = new NotificationManager({ store, vault, service, appUrl: 'http://127.0.0.1:3000' });
      expect(second.status().vapidPublicKey).toBe(manager.status().vapidPublicKey);
    } finally {
      manager.stop();
    }
  });
});
