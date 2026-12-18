self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let payload = { title: '信屿 · 新邮件', body: '收到新的未读邮件', tag: 'mailisle-push' };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' && parsed.body ? parsed.body : payload.body,
          messageId: typeof parsed.messageId === 'string' ? parsed.messageId : undefined,
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : payload.tag,
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: '/icon.svg',
      data: { messageId: payload.messageId },
    }),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = event.notification.data?.messageId;
  const messageId = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const mailbox = windows.find(client => new URL(client.url).pathname === '/');
    if (mailbox) {
      try {
        await mailbox.focus();
        mailbox.postMessage({ type: 'mailisle-open-notification', messageId });
        return;
      } catch { /* The window may have closed in the meantime. */ }
    }
    await self.clients.openWindow(messageId ? '/#mail=' + messageId : '/');
  })());
});
