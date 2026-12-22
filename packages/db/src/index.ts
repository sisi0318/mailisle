import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { and, eq, getTableColumns, inArray, lt, sql } from 'drizzle-orm';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Account, ContactSuggestion, Cursor, DraftInput, DraftSummary, FlagUpdate, Folder, FolderRole, ListInput, MailFlags, MailMetadata, Message, MessagePage, MessageTag, MoveReceipt, UnreadCounts, Upload } from '@mail/shared';
import * as schema from './schema';
import { previewText, SEARCH_INDEX_VERSION, searchExpression, tokenize } from './search';

const { bodyText: _bodyText, ...messageColumns } = getTableColumns(schema.messages);
// IMAP stores tags alongside status flags. Keep protocol and client housekeeping flags out of the picker.
const messageTagPredicate = sql`tag.type = 'text' AND length(tag.value) BETWEEN 1 AND 255
  AND substr(tag.value, 1, 1) <> char(92)
  AND lower(tag.value) NOT IN ('$forwarded', '$mdnsent', '$junk', '$notjunk', '$phishing', '$important',
    '$submitted', '$filtered', '$autojunk', '$autonotjunk', '$hasattachment')`;

export class MailStore {
  readonly sqlite: Database.Database;
  readonly db;

  constructor(filename: string, migrationsDir: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    this.sqlite = new Database(filename);
    this.sqlite.pragma('journal_mode = WAL');
    this.sqlite.pragma('foreign_keys = ON');
    this.sqlite.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)');
    for (const name of readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort()) {
      if (this.sqlite.prepare('SELECT 1 FROM migrations WHERE name = ?').get(name)) continue;
      this.sqlite.transaction(() => {
        this.sqlite.exec(readFileSync(join(migrationsDir, name), 'utf8'));
        this.sqlite.prepare('INSERT INTO migrations VALUES (?)').run(name);
      })();
    }
    this.db = drizzle(this.sqlite, { schema });
    this.upgradeSearchIndex();
  }

  /**
   * Writes every search row again after the stored token form changed. It runs before the store is used,
   * in batches, and records how far it got, so that an interrupted start continues instead of starting over.
   */
  private upgradeSearchIndex() {
    if (this.getSetting('search-index-version') === SEARCH_INDEX_VERSION) return;
    const total = (this.sqlite.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;
    const [version, position = ''] = (this.getSetting('search-index-progress') ?? '').split(':');
    let after = version === SEARCH_INDEX_VERSION ? position : '';
    if (total >= 1000) console.log(`正在升级搜索索引（共 ${total} 封邮件）…`);
    const batch = this.sqlite.prepare('SELECT id FROM messages WHERE id > ? ORDER BY id LIMIT 500');
    for (;;) {
      const rows = batch.all(after) as { id: string }[];
      if (!rows.length) break;
      after = rows.at(-1)!.id;
      this.sqlite.transaction(() => {
        for (const row of rows) this.indexMessage(row.id);
        this.setSetting('search-index-progress', `${SEARCH_INDEX_VERSION}:${after}`);
      })();
    }
    this.sqlite.transaction(() => {
      this.setSetting('search-index-version', SEARCH_INDEX_VERSION);
      this.sqlite.prepare('DELETE FROM settings WHERE key = ?').run('search-index-progress');
    })();
    if (total >= 1000) console.log('搜索索引升级完成');
  }

  close() { this.sqlite.close(); }
  getSetting(key: string) { return this.db.select().from(schema.settings).where(eq(schema.settings.key, key)).get()?.value; }
  setSetting(key: string, value: string) {
    this.db.insert(schema.settings).values({ key, value }).onConflictDoUpdate({ target: schema.settings.key, set: { value } }).run();
  }
  webSession(tokenHash: string) { return this.db.select().from(schema.webSessions).where(eq(schema.webSessions.tokenHash, tokenHash)).get(); }
  addWebSession(tokenHash: string, expiresAt: number, now = Date.now()) {
    this.db.delete(schema.webSessions).where(lt(schema.webSessions.expiresAt, now)).run();
    this.db.insert(schema.webSessions).values({ tokenHash, expiresAt }).run();
  }
  updateWebSessionExpiry(tokenHash: string, expiresAt: number) {
    return this.db.update(schema.webSessions).set({ expiresAt }).where(eq(schema.webSessions.tokenHash, tokenHash)).run().changes > 0;
  }
  deleteWebSession(tokenHash: string) { this.db.delete(schema.webSessions).where(eq(schema.webSessions.tokenHash, tokenHash)).run(); }
  deleteOtherWebSessions(keepTokenHash: string, now = Date.now()) {
    return this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
      return this.sqlite.prepare('DELETE FROM web_sessions WHERE token_hash <> ?').run(keepTokenHash).changes;
    })();
  }
  activeWebSessionCount(now = Date.now()) {
    return (this.sqlite.prepare('SELECT count(*) AS n FROM web_sessions WHERE expires_at > ?').get(now) as { n: number }).n;
  }
  pushSubscriptions() { return this.db.select().from(schema.pushSubscriptions).all(); }
  savePushSubscription(endpoint: string, p256dh: string, auth: string, userAgent = '') {
    const now = Date.now();
    this.db.insert(schema.pushSubscriptions)
      .values({ endpoint, p256dh, auth, userAgent: userAgent.slice(0, 300), createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: schema.pushSubscriptions.endpoint,
        set: { p256dh, auth, userAgent: userAgent.slice(0, 300), updatedAt: now },
      })
      .run();
  }
  deletePushSubscription(endpoint: string) {
    return this.db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.endpoint, endpoint)).run().changes > 0;
  }
  accounts(): Account[] {
    return this.db.select({ id: schema.accounts.id, name: schema.accounts.name, email: schema.accounts.email,
      lastSync: schema.accounts.lastSync, error: schema.accounts.error,
      receiveEnabled: schema.accounts.receiveEnabled, sendEnabled: schema.accounts.sendEnabled }).from(schema.accounts).orderBy(schema.accounts.sortOrder).all();
  }
  account(id: string) { return this.db.select().from(schema.accounts).where(eq(schema.accounts.id, id)).get(); }
  addAccount(name: string, email: string, encryptedConfig: string, channels = { receiveEnabled: true, sendEnabled: true }) {
    const id = randomUUID();
    const { position } = this.sqlite.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS position FROM accounts').get() as { position: number };
    this.db.insert(schema.accounts).values({ id, name, email, encryptedConfig, sortOrder: position, receiveEnabled: channels.receiveEnabled, sendEnabled: channels.sendEnabled }).run();
    return id;
  }
  reorderAccounts(ids: string[]) {
    this.sqlite.transaction(() => {
      ids.forEach((id, sortOrder) => this.db.update(schema.accounts).set({ sortOrder }).where(eq(schema.accounts.id, id)).run());
    })();
  }
  deleteAccount(id: string) { this.db.delete(schema.accounts).where(eq(schema.accounts.id, id)).run(); }
  updateAccountCredentials(id: string, encryptedConfig: string) {
    this.db.update(schema.accounts).set({ encryptedConfig }).where(eq(schema.accounts.id, id)).run();
  }
  updateAccount(id: string, name: string, email: string, encryptedConfig: string, resetMailbox: boolean, channels?: { receiveEnabled: boolean; sendEnabled: boolean }) {
    this.sqlite.transaction(() => {
      if (resetMailbox) {
        this.db.delete(schema.folders).where(eq(schema.folders.accountId, id)).run();
        this.db.delete(schema.messages).where(eq(schema.messages.accountId, id)).run();
        this.db.delete(schema.threadKeys).where(eq(schema.threadKeys.accountId, id)).run();
      }
      this.db.update(schema.accounts).set({ name, email, encryptedConfig, error: null,
        ...(channels ? { receiveEnabled: channels.receiveEnabled, sendEnabled: channels.sendEnabled } : {}),
        ...(resetMailbox ? { lastSync: null } : {}) }).where(eq(schema.accounts.id, id)).run();
    })();
  }
  upload(id: string) { return this.db.select().from(schema.uploads).where(eq(schema.uploads.id, id)).get(); }
  addUpload(upload: Upload) { this.db.insert(schema.uploads).values(upload).run(); }
  removeUpload(id: string) { this.db.delete(schema.uploads).where(eq(schema.uploads.id, id)).run(); }
  uploadInUse(id: string) { return !!this.sqlite.prepare('SELECT 1 FROM drafts d, json_each(d.attachment_ids) a WHERE a.value = ? LIMIT 1').get(id); }
  unusedUploads(before: number) {
    return this.db.select().from(schema.uploads).where(sql`created_at < ${before} AND NOT EXISTS (SELECT 1 FROM drafts d, json_each(d.attachment_ids) a WHERE a.value = uploads.id)`).all();
  }
  draft(id: string) { return this.db.select().from(schema.drafts).where(eq(schema.drafts.id, id)).get(); }
  drafts(accountId?: string): DraftSummary[] {
    return this.db.select({ id: schema.drafts.id, accountId: schema.drafts.accountId, to: schema.drafts.to, subject: schema.drafts.subject,
      updatedAt: schema.drafts.updatedAt, attachmentCount: sql<number>`json_array_length(attachment_ids)` }).from(schema.drafts)
      .where(accountId ? eq(schema.drafts.accountId, accountId) : undefined).orderBy(sql`updated_at DESC`).all();
  }
  saveDraft(id: string, input: DraftInput) {
    const values = { ...input, html: input.html ?? null, inReplyTo: input.inReplyTo ?? null, updatedAt: Date.now() };
    this.db.insert(schema.drafts).values({ id, ...values }).onConflictDoUpdate({ target: schema.drafts.id, set: values }).run();
  }
  deleteDraft(id: string) { this.db.delete(schema.drafts).where(eq(schema.drafts.id, id)).run(); }
  unreadCounts(): UnreadCounts {
    const rows = this.sqlite.prepare(`WITH unread AS MATERIALIZED (
      SELECT id, account_id FROM messages m WHERE EXISTS (SELECT 1 FROM locations l WHERE l.message_id = m.id) AND NOT EXISTS (
        SELECT 1 FROM locations l, json_each(l.flags) flag WHERE l.message_id = m.id AND flag.value = ?
      )
    ), inbox AS (
      SELECT DISTINCT u.id, u.account_id FROM unread u JOIN locations l ON l.message_id = u.id JOIN folders f ON f.id = l.folder_id WHERE f.role = 'inbox'
    )
    SELECT 'folder' kind,l.folder_id key,count(DISTINCT u.id) n FROM unread u JOIN locations l ON l.message_id=u.id GROUP BY l.folder_id
    UNION ALL SELECT 'account',account_id,count(*) FROM inbox GROUP BY account_id
    UNION ALL SELECT 'view','inbox',count(*) FROM inbox
    UNION ALL SELECT 'view','all',count(*) FROM unread
    UNION ALL SELECT 'view','starred',count(*) FROM unread u WHERE EXISTS (
      SELECT 1 FROM locations l,json_each(l.flags) flag WHERE l.message_id=u.id AND flag.value=?
    )
    UNION ALL SELECT 'view','drafts',count(*) FROM drafts`).all('\\Seen', '\\Flagged') as { kind: string; key: string; n: number }[];
    const counts: UnreadCounts = { inbox: 0, all: 0, starred: 0, drafts: 0, accounts: {}, folders: {} };
    for (const row of rows) {
      if (row.kind === 'folder') counts.folders[row.key] = row.n;
      else if (row.kind === 'account') counts.accounts[row.key] = row.n;
      else counts[row.key as 'inbox' | 'all' | 'starred' | 'drafts'] = row.n;
    }
    return counts;
  }
  syncStatus(id: string, error: string | null) {
    this.db.update(schema.accounts).set(error ? { error } : { error: null, lastSync: Date.now() }).where(eq(schema.accounts.id, id)).run();
  }
  folders(accountId?: string): Folder[] {
    return this.db.select().from(schema.folders).where(accountId ? eq(schema.folders.accountId, accountId) : undefined).all();
  }
  folder(id: string) { return this.db.select().from(schema.folders).where(eq(schema.folders.id, id)).get(); }
  folderUids(id: string): number[] {
    return this.db.select({ uid: schema.locations.uid }).from(schema.locations).where(eq(schema.locations.folderId, id)).all().map(row => row.uid);
  }
  saveFolders(accountId: string, folders: { path: string; name: string; role: FolderRole; delimiter?: string | null }[]) {
    this.sqlite.transaction(() => {
      for (const folder of folders) {
        this.db.insert(schema.folders).values({ ...folder, id: randomUUID(), accountId }).onConflictDoUpdate({
          target: [schema.folders.accountId, schema.folders.path], set: { name: folder.name, role: folder.role, delimiter: folder.delimiter ?? null },
        }).run();
      }
      const paths = new Set(folders.map(folder => folder.path));
      for (const folder of this.folders(accountId)) {
        if (!paths.has(folder.path)) this.db.delete(schema.folders).where(eq(schema.folders.id, folder.id)).run();
      }
      this.removeOrphans();
    })();
    return this.folders(accountId);
  }
  beginFolder(folderId: string, uidValidity: string) {
    const folder = this.folder(folderId);
    if (!folder || folder.uidValidity === uidValidity) return;
    this.sqlite.transaction(() => {
      this.db.delete(schema.locations).where(eq(schema.locations.folderId, folderId)).run();
      // Mail known only by its old UID can never be matched again. It goes now, instead of staying as a second
      // copy of itself until the folder has been read in full. Mail with a provider ID is recognised when it is
      // fetched again and keeps its row, body cache and search entry; until then list() and the counts skip it.
      this.sqlite.prepare(`DELETE FROM messages WHERE account_id = ? AND remote_key NOT LIKE 'provider:%'
        AND NOT EXISTS (SELECT 1 FROM locations WHERE locations.message_id = messages.id)`).run(folder.accountId);
      this.db.update(schema.folders).set({ uidValidity, uidNext: 1, modseq: null, syncComplete: false }).where(eq(schema.folders.id, folderId)).run();
    })();
  }
  applyBatch(folder: Folder, records: MailMetadata[]) {
    return this.sqlite.transaction(() => {
      const newUnread: { id: string; uid: number }[] = [];
      for (const record of records) {
        const remoteKey = record.remoteId ? `provider:${record.remoteId}` : `${folder.id}:${folder.uidValidity}:${record.uid}`;
        const existing = this.db.select().from(schema.messages).where(and(eq(schema.messages.accountId, folder.accountId), eq(schema.messages.remoteKey, remoteKey))).get();
        const id = existing?.id ?? randomUUID();
        const threadId = this.resolveThread(folder.accountId, record, existing?.threadId);
        const values = { id, accountId: folder.accountId, remoteKey, threadId, messageId: record.messageId,
          references: record.references, subject: record.subject, from: record.from, to: record.to, replyTo: record.replyTo, date: record.date };
        this.db.insert(schema.messages).values(values).onConflictDoUpdate({ target: schema.messages.id, set: values }).run();
        const flags = [...record.flags].sort();
        this.db.insert(schema.locations).values({ folderId: folder.id, uid: record.uid, messageId: id, flags })
          .onConflictDoUpdate({ target: [schema.locations.folderId, schema.locations.uid], set: { messageId: id, flags } }).run();
        this.indexMessage(id);
        if (!existing && !flags.includes('\\Seen')) newUnread.push({ id, uid: record.uid });
      }
      return newUnread;
    })();
  }
  applyFlags(folderId: string, records: MailFlags[]) {
    const update = this.sqlite.prepare('UPDATE locations SET flags = ? WHERE folder_id = ? AND uid = ? AND flags <> ?');
    return this.sqlite.transaction(() => {
      let changed = 0;
      for (const record of records) {
        const flags = JSON.stringify([...record.flags].sort());
        changed += update.run(flags, folderId, record.uid, flags).changes;
      }
      return changed;
    })();
  }
  patchFlags(folderId: string, uid: number, update: FlagUpdate) {
    const location = this.db.select().from(schema.locations).where(and(eq(schema.locations.folderId, folderId), eq(schema.locations.uid, uid))).get();
    if (!location) return;
    const flags = new Set(location.flags);
    for (const [key, flag] of [['seen', '\\Seen'], ['starred', '\\Flagged']] as const) {
      if (update[key] === true) flags.add(flag);
      if (update[key] === false) flags.delete(flag);
    }
    this.applyFlags(folderId, [{ uid, flags: [...flags] }]);
  }
  markFolderRead(folderId: string, uidNext: number) {
    return this.sqlite.prepare(`UPDATE locations SET flags = json_insert(flags, '$[#]', ?)
      WHERE folder_id = ? AND uid < ? AND NOT EXISTS (SELECT 1 FROM json_each(locations.flags) WHERE value = ?)`)
      .run('\\Seen', folderId, uidNext, '\\Seen').changes;
  }
  moveLocation(folderId: string, uid: number, target: Folder, receipt: MoveReceipt): boolean {
    return this.sqlite.transaction(() => {
      const location = this.db.select().from(schema.locations).where(and(eq(schema.locations.folderId, folderId), eq(schema.locations.uid, uid))).get();
      if (!location) return false;
      const mapped = receipt.uid !== undefined && receipt.uidValidity !== undefined;
      if (mapped) {
        this.beginFolder(target.id, receipt.uidValidity!);
        this.db.insert(schema.locations).values({ folderId: target.id, uid: receipt.uid!, messageId: location.messageId, flags: location.flags })
          .onConflictDoUpdate({ target: [schema.locations.folderId, schema.locations.uid], set: { messageId: location.messageId, flags: location.flags } }).run();
        const message = this.db.select().from(schema.messages).where(eq(schema.messages.id, location.messageId)).get()!;
        if (!message.remoteKey.startsWith('provider:')) {
          const remoteKey = `${target.id}:${receipt.uidValidity}:${receipt.uid}`;
          // A scan of the destination can have stored the moved message under this key already. Its location was
          // pointed at the original just above, so that row is an empty duplicate and would collide on the key.
          this.sqlite.prepare('DELETE FROM messages WHERE account_id = ? AND remote_key = ? AND id <> ?').run(message.accountId, remoteKey, message.id);
          this.db.update(schema.messages).set({ remoteKey }).where(eq(schema.messages.id, message.id)).run();
        }
      }
      this.db.delete(schema.locations).where(and(eq(schema.locations.folderId, folderId), eq(schema.locations.uid, uid))).run();
      if (!mapped) this.sqlite.prepare('DELETE FROM messages WHERE id = ? AND NOT EXISTS (SELECT 1 FROM locations WHERE message_id = ?)').run(location.messageId, location.messageId);
      return mapped;
    })();
  }
  finishFolder(folderId: string, cursor: Cursor, uids: number[]) {
    this.sqlite.transaction(() => {
      const present = new Set(uids);
      // A move can add a destination UID between scan batches; the older snapshot cannot delete it.
      const local = this.db.select({ uid: schema.locations.uid }).from(schema.locations).where(and(eq(schema.locations.folderId, folderId), lt(schema.locations.uid, cursor.uidNext))).all();
      for (const item of local) if (!present.has(item.uid)) {
        this.db.delete(schema.locations).where(and(eq(schema.locations.folderId, folderId), eq(schema.locations.uid, item.uid))).run();
      }
      this.db.update(schema.folders).set({ ...cursor, syncComplete: true }).where(eq(schema.folders.id, folderId)).run();
      this.removeOrphans();
    })();
  }
  messageTags(accountId?: string): MessageTag[] {
    return this.db.all<MessageTag>(sql`
      SELECT combinations.account_id AS accountId, lower(tag.value) AS keyword, min(tag.value) AS label
      FROM (
        SELECT DISTINCT f.account_id, l.flags FROM locations l JOIN folders f ON f.id = l.folder_id
        ${accountId ? sql`WHERE f.account_id = ${accountId}` : sql.empty()}
      ) AS combinations, json_each(combinations.flags) tag
      WHERE ${messageTagPredicate}
      GROUP BY combinations.account_id, lower(tag.value)
      ORDER BY lower(tag.value)
    `);
  }
  /** Suggests recent recipients and senders from local messages and configured accounts. */
  contacts(query = '', limit = 12): ContactSuggestion[] {
    const needle = query.trim().toLowerCase();
    const capped = Math.min(Math.max(limit, 1), 30);
    const seen = new Map<string, { name: string; address: string; count: number; lastDate: number }>();
    const add = (name: string, address: string, date: number) => {
      const cleanAddress = address.trim();
      if (!cleanAddress || !cleanAddress.includes('@')) return;
      const key = cleanAddress.toLowerCase();
      const cleanName = name.trim();
      const existing = seen.get(key);
      if (existing) {
        existing.count++;
        if (date > existing.lastDate) existing.lastDate = date;
        if (!existing.name && cleanName) existing.name = cleanName;
      } else {
        seen.set(key, { name: cleanName, address: cleanAddress, count: 1, lastDate: date });
      }
    };
    const recent = this.db.select({ from: schema.messages.from, to: schema.messages.to, replyTo: schema.messages.replyTo, date: schema.messages.date })
      .from(schema.messages).orderBy(sql`date DESC`).limit(500).all();
    for (const row of recent) {
      for (const item of [...row.to, ...row.from, ...row.replyTo]) add(item.name, item.address, row.date);
    }
    for (const account of this.accounts()) add(account.name, account.email, 0);
    const matched = [...seen.values()].filter(entry =>
      !needle || entry.address.toLowerCase().includes(needle) || entry.name.toLowerCase().includes(needle),
    );
    matched.sort((a, b) => {
      if (needle) {
        const aStarts = a.address.toLowerCase().startsWith(needle) || a.name.toLowerCase().startsWith(needle) ? 1 : 0;
        const bStarts = b.address.toLowerCase().startsWith(needle) || b.name.toLowerCase().startsWith(needle) ? 1 : 0;
        if (aStarts !== bStarts) return bStarts - aStarts;
      }
      return b.count - a.count || b.lastDate - a.lastDate || a.address.localeCompare(b.address);
    });
    return matched.slice(0, capped).map(({ name, address }) => ({ name, address }));
  }
  list(input: ListInput): MessagePage {
    const conditions = [];
    if (input.accountId) conditions.push(eq(schema.messages.accountId, input.accountId));
    if (input.folderId) {
      conditions.push(sql`EXISTS (SELECT 1 FROM locations l WHERE l.message_id = messages.id AND l.folder_id = ${input.folderId})`);
    } else if (input.view === 'inbox' && !input.q) {
      conditions.push(sql`EXISTS (SELECT 1 FROM locations l JOIN folders f ON f.id = l.folder_id WHERE l.message_id = messages.id AND f.role = 'inbox')`);
    } else if (input.view !== 'starred') {
      // Mail whose folder is being read again after a UIDVALIDITY change is in no folder for a moment.
      conditions.push(sql`EXISTS (SELECT 1 FROM locations l WHERE l.message_id = messages.id)`);
    }
    const hasFlag = (flag: string) => sql`EXISTS (SELECT 1 FROM locations l, json_each(l.flags) f WHERE l.message_id = messages.id AND f.value = ${flag})`;
    if (input.view === 'starred' || input.starred) conditions.push(hasFlag('\\Flagged'));
    if (input.read) conditions.push(input.read === 'read' ? hasFlag('\\Seen') : sql`NOT ${hasFlag('\\Seen')}`);
    if (input.tags?.length) {
      const tags = sql.join(input.tags.map(tag => sql`${tag.toLowerCase()}`), sql`, `);
      conditions.push(sql`EXISTS (SELECT 1 FROM locations l, json_each(l.flags) tag
        WHERE l.message_id = messages.id AND ${messageTagPredicate}
          AND (messages.account_id || ':' || lower(tag.value)) IN (${tags}))`);
    }
    if (input.q) {
      const expression = searchExpression(input.q);
      conditions.push(expression
        ? sql`messages.id IN (SELECT id FROM message_search WHERE message_search MATCH ${expression})`
        : sql`instr(lower(subject || ' ' || from_json || ' ' || to_json || ' ' || body_text), lower(${input.q})) > 0`);
    }
    const where = and(...conditions);
    const total = this.db.select({ count: sql<number>`count(*)` }).from(schema.messages).where(where).get()!.count;
    const rows = this.db.select(messageColumns).from(schema.messages).where(where).orderBy(sql`date DESC, id DESC`).limit(input.limit).offset(input.offset).all();
    return { messages: rows.map(row => this.toMessage(row)), total, nextOffset: input.offset + rows.length < total ? input.offset + rows.length : null };
  }
  hasMessage(id: string) { return !!this.sqlite.prepare('SELECT 1 FROM messages WHERE id = ?').get(id); }
  messageIds(accountId: string) { return this.db.select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.accountId, accountId)).all().map(row => row.id); }
  message(id: string): Message | undefined {
    const row = this.db.select(messageColumns).from(schema.messages).where(eq(schema.messages.id, id)).get();
    return row && this.toMessage(row);
  }
  thread(id: string): Message[] {
    return this.db.select(messageColumns).from(schema.messages).where(eq(schema.messages.threadId, id)).orderBy(schema.messages.date).all().map(row => this.toMessage(row));
  }
  messageLocations(id: string) {
    return this.db.select({ folder: schema.folders, uid: schema.locations.uid, flags: schema.locations.flags }).from(schema.locations)
      .innerJoin(schema.folders, eq(schema.folders.id, schema.locations.folderId)).where(eq(schema.locations.messageId, id)).all();
  }
  /** Resolves a provider remote ID (stripping the `provider:` prefix) from a folder + UID pair. */
  locationRemoteId(folderId: string, uid: number): string | undefined {
    const row = this.db.select({ remoteKey: schema.messages.remoteKey })
      .from(schema.locations)
      .innerJoin(schema.messages, eq(schema.messages.id, schema.locations.messageId))
      .where(and(eq(schema.locations.folderId, folderId), eq(schema.locations.uid, uid)))
      .get();
    return row?.remoteKey.startsWith('provider:') ? row.remoteKey.slice('provider:'.length) : undefined;
  }
  /** Stores a server-provided list snippet as preview when full body text has not been indexed yet. */
  saveSnippet(accountId: string, remoteId: string, snippet: string) {
    const preview = previewText(snippet);
    if (!preview) return;
    this.db.update(schema.messages)
      .set({ preview })
      .where(and(
        eq(schema.messages.accountId, accountId),
        eq(schema.messages.remoteKey, `provider:${remoteId}`),
        eq(schema.messages.bodyIndexed, false),
        eq(schema.messages.preview, ''),
      ))
      .run();
  }
  cacheBody(id: string, text: string) {
    return this.writeBodyText(id, text, true);
  }
  indexBody(id: string, text: string) {
    return this.writeBodyText(id, text, false);
  }
  pendingBodies(accountId: string, limit = 20, before?: { date: number; id: string }) {
    return this.db.select({ id: schema.messages.id, date: schema.messages.date }).from(schema.messages).where(and(
      eq(schema.messages.accountId, accountId), eq(schema.messages.bodyIndexed, false),
      before ? sql`(date, id) < (${before.date}, ${before.id})` : undefined,
    )).orderBy(sql`date DESC, id DESC`).limit(limit).all();
  }
  private writeBodyText(id: string, text: string, complete: boolean) {
    return this.sqlite.transaction(() => {
      const result = this.db.update(schema.messages).set({ bodyText: text, preview: previewText(text), bodyIndexed: true,
        ...(complete ? { cached: true } : {}) }).where(and(eq(schema.messages.id, id),
        complete ? undefined : eq(schema.messages.bodyIndexed, false))).run();
      if (result.changes) this.indexMessage(id);
      return result.changes > 0;
    })();
  }
  private indexMessage(id: string) {
    const message = this.db.select().from(schema.messages).where(eq(schema.messages.id, id)).get()!;
    const content = tokenize([message.subject, ...message.from.map(a => `${a.name} ${a.address}`), ...message.to.map(a => `${a.name} ${a.address}`), message.bodyText].join(' '));
    const row = this.db.select().from(schema.messageSearchRows).where(eq(schema.messageSearchRows.messageId, id)).get();
    const rowId = row?.id ?? Number(this.db.insert(schema.messageSearchRows).values({ messageId: id }).run().lastInsertRowid);
    this.sqlite.prepare('INSERT OR REPLACE INTO message_search(rowid, id, content) VALUES (?, ?, ?)').run(rowId, id, content);
  }
  private resolveThread(accountId: string, message: MailMetadata, current?: string): string {
    if (message.providerThreadId) return `${accountId}:provider:${message.providerThreadId}`;
    // One statement binds every reference, so a crafted header with tens of thousands of them must stay under SQLite's variable limit.
    const refs = [...new Set([message.messageId, ...message.references.slice(-200)].filter(Boolean))];
    if (!refs.length) return current ?? randomUUID();
    const related = this.db.select({ threadId: schema.threadKeys.threadId }).from(schema.threadKeys).where(and(
      eq(schema.threadKeys.accountId, accountId), inArray(schema.threadKeys.reference, refs),
    )).all();
    const threads = [...new Set([...related.map(row => row.threadId), ...(current ? [current] : [])])];
    const threadId = threads[0] ?? randomUUID();
    if (threads.length > 1) {
      const merged = threads.filter(id => id !== threadId);
      this.db.update(schema.messages).set({ threadId }).where(inArray(schema.messages.threadId, merged)).run();
      this.db.update(schema.threadKeys).set({ threadId }).where(inArray(schema.threadKeys.threadId, merged)).run();
    }
    for (const reference of refs) this.db.insert(schema.threadKeys).values({ accountId, reference, threadId }).onConflictDoNothing().run();
    return threadId;
  }
  private toMessage(row: Omit<typeof schema.messages.$inferSelect, 'bodyText'>): Message {
    const locations = this.messageLocations(row.id);
    const flags = locations.flatMap(location => location.flags);
    return { id: row.id, accountId: row.accountId, messageId: row.messageId, references: row.references,
      threadId: row.threadId, subject: row.subject, from: row.from, to: row.to, replyTo: row.replyTo, date: row.date,
      preview: previewText(row.preview), cached: row.cached, seen: flags.includes('\\Seen'), starred: flags.includes('\\Flagged'),
      folderIds: locations.map(location => location.folder.id) };
  }
  private removeOrphans() {
    this.sqlite.exec('DELETE FROM messages WHERE NOT EXISTS (SELECT 1 FROM locations WHERE locations.message_id = messages.id)');
  }
}
