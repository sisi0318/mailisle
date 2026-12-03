import { createHash } from 'node:crypto';
import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import { agentlyStartSchema, sendSchema, type Folder } from '@mail/shared';
import { database } from '../../../tests/fixtures';
import {
  AgentlyAdapter,
  AgentlyAuthFlow,
  AgentlyTokenManager,
  messageIdToUid,
  type AgentlyHttpRequest,
  type AgentlyTransport,
} from './agently';
import { Vault } from './crypto';
import { OAuthManager, type AccountConfig } from './oauth';

function jsonRes(status: number, data: unknown, headers: Record<string, string> = {}) {
  return { status, headers, text: JSON.stringify(data) };
}

describe('Agently Mail integration', () => {
  it('completes device OAuth flow, lists aliases, and produces an Agently account config', async () => {
    const store = database();
    const vault = new Vault(Buffer.alloc(32));
    const oauth = new OAuthManager(store, vault);
    let polled = 0;

    const transport: AgentlyTransport = async (req: AgentlyHttpRequest) => {
      if (req.method === 'POST' && req.url.endsWith('/oauth/device?func=1')) {
        return jsonRes(200, {
          poll_url: 'https://auth.agent.qq.com/oauth/device?func=2&device_code=dc_test',
          browser_url: 'https://agent.qq.com/page/oauth?oauth_type=device&user_code=uc_test',
          input_code: 'ic_123456',
          expires_in: 600,
        });
      }
      if (req.method === 'GET' && req.url.includes('device_code=dc_test')) {
        polled++;
        if (polled === 1) return jsonRes(200, { status: 'pending' });
        return jsonRes(200, {
          status: 'authorized',
          app_id: 'cli_002e8cd1a17d488f',
          access_token: 'tok_initial',
          refresh_token: 'ref_initial',
          expires_in: 3600,
        });
      }
      if (req.method === 'GET' && req.url.endsWith('/v1/me')) {
        expect(req.headers?.Authorization).toBe('Bearer tok_initial');
        return jsonRes(200, {
          data: {
            aliases: [
              { alias_id: 'alias_1', email: 'bot@agent.qq.com', name: 'bot', is_primary: true },
              { alias_id: 'alias_2', email: 'ops@agent.qq.com', name: 'ops', is_primary: false },
            ],
          },
        });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const flow = new AgentlyAuthFlow(oauth, undefined, transport);
    try {
      const started = await flow.start('sess-1', agentlyStartSchema.parse({ receiveEnabled: true, sendEnabled: true }));
      expect(started.status).toBe('waiting');
      expect(started.authorizationUrl).toContain('agent.qq.com/page/oauth');
      expect(started.inputCode).toBe('ic_123456');

      const pending = await flow.status(started.id, 'sess-1');
      expect(pending.status).toBe('waiting');

      // Wait past the 1.5s poll throttle or directly advance via a short delay isn't needed if we wait 1.6s;
      // simulate immediate next poll by testing a fresh ready session too.
      await new Promise(resolve => setTimeout(resolve, 1550));
      const ready = await flow.status(started.id, 'sess-1');
      expect(ready.status).toBe('ready');
      expect(ready.aliases?.map(a => a.email)).toEqual(['bot@agent.qq.com', 'ops@agent.qq.com']);

      let savedConfig: AccountConfig | undefined;
      const done = await flow.finish(started.id, 'sess-1', { aliasId: 'alias_2', name: '运维 Agent' }, async config => {
        savedConfig = config;
        return 'acc-new';
      });
      expect(done.status).toBe('complete');
      expect(done.accountId).toBe('acc-new');
      expect(savedConfig).toMatchObject({
        protocol: 'agently',
        name: '运维 Agent',
        email: 'ops@agent.qq.com',
        agently: { aliasId: 'alias_2', accessToken: 'tok_initial', refreshToken: 'ref_initial' },
      });
    } finally {
      flow.close();
      store.close();
    }
  });

  it('refreshes expired tokens, syncs paginated folders, builds RFC822 with attachments, and handles 428 confirmation on send & delete', async () => {
    const store = database();
    const vault = new Vault(Buffer.alloc(32));
    const oauth = new OAuthManager(store, vault);
    const baseConfig: AccountConfig = {
      protocol: 'agently',
      name: 'Agent',
      email: 'bot@agent.qq.com',
      receiveEnabled: true,
      sendEnabled: true,
      imap: { host: 'api.agent.qq.com', port: 443, security: 'tls', user: 'bot@agent.qq.com' },
      smtp: { host: 'api.agent.qq.com', port: 443, security: 'tls', user: 'bot@agent.qq.com' },
      sentCopy: 'server',
      agently: {
        appId: 'cli_002e8cd1a17d488f',
        aliasId: 'alias_1',
        accessToken: 'tok_expired',
        refreshToken: 'ref_1',
        expiresAt: Date.now() - 10_000,
      },
    };
    const accountId = store.addAccount(baseConfig.name, baseConfig.email, vault.encrypt(baseConfig));

    const requests: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    const transport: AgentlyTransport = async req => {
      const parsedBody = req.body && req.headers?.['Content-Type'] === 'application/json' ? JSON.parse(req.body) as Record<string, unknown> : undefined;
      requests.push({ method: req.method, url: req.url, body: parsedBody });

      if (req.method === 'POST' && req.url.endsWith('/oauth/token')) {
        expect(req.body).toContain('grant_type=refresh_token');
        expect(req.body).toContain('refresh_token=ref_1');
        return jsonRes(200, { access_token: 'tok_fresh', refresh_token: 'ref_2', expires_in: 3600, token_type: 'Bearer' });
      }
      expect(req.headers?.Authorization).toBe('Bearer tok_fresh');

      if (req.method === 'GET' && req.url.endsWith('/v1/me')) {
        return jsonRes(200, { data: { aliases: [{ alias_id: 'alias_1', email: 'bot@agent.qq.com', name: 'bot', is_primary: true }] } });
      }
      if (req.method === 'GET' && req.url.includes('/v1/aliases/alias_1/messages?dir=inbox')) {
        if (!req.url.includes('cursor=')) {
          return jsonRes(200, {
            data: [{
              message_id: 'msg_1',
              dir: { dir_id: 1, dir_name: 'inbox' },
              from: { email: 'alice@example.com', name: 'Alice' },
              to: [{ email: 'bot@agent.qq.com', name: 'bot' }],
              subject: '带附件测试',
              snippet: '这是摘要内容',
              is_read: false,
              has_attachments: true,
              created_at: '2026-12-03T10:00:00Z',
            }],
            pagination: { next_cursor: 'cur_2', has_more: true },
          });
        }
        return jsonRes(200, {
          data: [{
            message_id: 'msg_2',
            dir: { dir_id: 1, dir_name: 'inbox' },
            from: { email: 'bob@example.com', name: 'Bob' },
            to: [{ email: 'bot@agent.qq.com', name: 'bot' }],
            subject: '第二页邮件',
            snippet: '第二页摘要',
            is_read: true,
            has_attachments: false,
            created_at: '2026-12-03T09:00:00Z',
          }],
          pagination: { next_cursor: '', has_more: false },
        });
      }
      if (req.method === 'GET' && req.url.endsWith('/v1/aliases/alias_1/messages/msg_1')) {
        return jsonRes(200, {
          data: {
            message_id: 'msg_1',
            from: { email: 'alice@example.com', name: 'Alice' },
            to: [{ email: 'bot@agent.qq.com', name: 'bot' }],
            subject: '带附件测试',
            body: '<p>正文内容</p>',
            body_format: 'HTML',
            rfc_message_id: '<rfc-1@example.com>',
            created_at: '2026-12-03T10:00:00Z',
            attachments: [
              { attachment_id: 'att_1', filename: 'pic.png', content_type: 'image/png', size: '8' },
              { filename: 'huge.zip', download_url: 'https://agent.qq.com/dl/huge.zip', size: '99999999' },
            ],
          },
        });
      }
      if (req.method === 'GET' && req.url.endsWith('/v1/aliases/alias_1/messages/msg_1/attachments/att_1')) {
        return jsonRes(200, { content: pngBytes.toString('base64'), filename: 'pic.png', content_type: 'image/png' });
      }
      if (req.method === 'POST' && req.url.endsWith('/v1/aliases/alias_1/messages/send')) {
        if (!parsedBody?.confirmation_token) {
          return jsonRes(428, { error: { code: 'CONFIRMATION_REQUIRED', details: { confirmation_token: 'ctk_send_1' } } });
        }
        expect(parsedBody.confirmation_token).toBe('ctk_send_1');
        return jsonRes(200, { queued: true });
      }
      if (req.method === 'DELETE' && req.url.endsWith('/v1/aliases/alias_1/messages/msg_1')) {
        if (!parsedBody?.confirmation_token) {
          return jsonRes(428, { error: { code: 'CONFIRMATION_REQUIRED', details: { confirmation_token: 'ctk_del_1' } } });
        }
        expect(parsedBody.confirmation_token).toBe('ctk_del_1');
        return jsonRes(200, { data: { message_id: 'msg_1', deleted: true } });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const tokens = new AgentlyTokenManager(store, vault, oauth, undefined, transport);
    const snippets: [string, string][] = [];
    const adapter = new AgentlyAdapter(baseConfig, {
      accessToken: force => tokens.accessToken(baseConfig, accountId, force),
      resolveRemoteId: (folderId, uid) => store.locationRemoteId(folderId, uid),
      onSnippet: (id, snippet) => { snippets.push([id, snippet]); },
      transport,
      rateLimit: { maxPerWindow: 1000, windowMs: 1 },
    });

    try {
      const folders = await adapter.listFolders();
      expect(folders.map(f => f.path)).toEqual(['inbox', 'sent', 'trash', 'spam']);

      // Persisted credentials should now carry the refreshed token.
      const persisted = vault.decrypt<AccountConfig>(store.account(accountId)!.encryptedConfig);
      expect(persisted.agently?.accessToken).toBe('tok_fresh');
      expect(persisted.agently?.refreshToken).toBe('ref_2');

      const savedFolders = store.saveFolders(accountId, folders);
      const inbox = savedFolders.find(f => f.role === 'inbox')! as Folder;

      const records: unknown[] = [];
      const syncResult = await adapter.sync(inbox, {
        knownUids: [],
        begin: validity => store.beginFolder(inbox.id, validity),
        messages: batch => { records.push(...batch); store.applyBatch(inbox, batch); },
        flags: () => {},
      });
      expect(syncResult.uids).toHaveLength(2);
      expect(records).toHaveLength(2);
      expect(snippets).toEqual([['msg_1', '这是摘要内容'], ['msg_2', '第二页摘要']]);

      // Fetch RFC 822 source and verify attachments & large-attachment link preservation.
      const uid1 = messageIdToUid('msg_1');
      const raw = await adapter.source(inbox, uid1);
      const parsed = await PostalMime.parse(raw);
      expect(parsed.subject).toBe('带附件测试');
      expect(parsed.html).toContain('正文内容');
      expect(parsed.html).toContain('https://agent.qq.com/dl/huge.zip');
      expect(parsed.attachments).toHaveLength(1);
      expect(parsed.attachments[0].filename).toBe('pic.png');
      expect(Buffer.from(parsed.attachments[0].content as Uint8Array)).toEqual(pngBytes);

      // Send with attachment and verify sha1 + 428 two-phase confirmation.
      const fileContent = Buffer.from('hello-agently');
      const expectedSha1 = createHash('sha1').update(fileContent).digest('hex');
      await adapter.send(
        sendSchema.parse({ accountId, to: ['1070330078@qq.com'], subject: '测试', text: '纯文本', html: '<p>你好</p>' }),
        'sent',
        [{ filename: 'note.txt', mimeType: 'text/plain', content: fileContent }],
      );
      const sendCalls = requests.filter(r => r.url.endsWith('/messages/send'));
      expect(sendCalls).toHaveLength(2);
      expect(sendCalls[1].body?.body_format).toBe('HTML');
      expect((sendCalls[1].body?.attachments as { sha1: string; content: string }[])[0]).toMatchObject({
        sha1: expectedSha1,
        content: fileContent.toString('base64'),
      });

      // Delete (move to trash) triggers 428 -> DELETE with confirmation_token.
      await adapter.move(inbox, uid1, 'trash');
      const delCalls = requests.filter(r => r.method === 'DELETE');
      expect(delCalls).toHaveLength(2);

      // Unsupported operations throw clear user-facing errors.
      await expect(adapter.flags(inbox, uid1, { starred: true })).rejects.toThrow('星标');
      await expect(adapter.move(inbox, uid1, 'archive')).rejects.toThrow('已删除');
    } finally {
      await adapter.close();
      store.close();
    }
  });
});
