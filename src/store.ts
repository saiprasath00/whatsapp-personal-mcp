// TypeScript | store.ts | Node >= 22.5 (Windows / Linux / Android Termux) | Local SQLite store for WhatsApp chats, messages, contacts, and stickers

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type ChatType = 'personal' | 'business' | 'group' | 'channel';

export interface ChatRecord {
  jid: string;
  name: string;
  chat_type: ChatType;
  unread_count: number;
  last_message_ts: number;
  last_message_preview: string;
  is_business: number;
}

export interface ContactRecord {
  jid: string;
  name: string;
  notify: string;
  verified_name: string;
  is_business: number;
  updated_at: number;
}

export interface MessageRecord {
  id: string;
  chat_jid: string;
  sender_jid: string;
  sender_name: string;
  from_me: number;
  timestamp: number;
  message_type: string;
  text: string;
  quoted_id: string | null;
  sticker_id: string | null;
}

export interface StickerRecord {
  id: string;
  sha256: string;
  file_path: string;
  mime_type: string;
  is_animated: number;
  chat_jid: string | null;
  message_id: string | null;
  label: string;
  created_at: number;
}

export class LocalStore {
  private readonly db: DatabaseSync;
  public readonly dataDir: string;
  public readonly stickersDir: string;
  public readonly dbPath: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.stickersDir = path.join(this.dataDir, 'stickers');
    this.dbPath = path.join(this.dataDir, 'whatsapp.db');

    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.stickersDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        notify TEXT NOT NULL DEFAULT '',
        verified_name TEXT NOT NULL DEFAULT '',
        is_business INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS chats (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        chat_type TEXT NOT NULL DEFAULT 'personal',
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_message_ts INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        is_business INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        from_me INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER NOT NULL DEFAULT 0,
        message_type TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL DEFAULT '',
        quoted_id TEXT,
        sticker_id TEXT
      );

      CREATE TABLE IF NOT EXISTS stickers (
        id TEXT PRIMARY KEY,
        sha256 TEXT UNIQUE NOT NULL,
        file_path TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'image/webp',
        is_animated INTEGER NOT NULL DEFAULT 0,
        chat_jid TEXT,
        message_id TEXT,
        label TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_jid, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_chats_ts ON chats(last_message_ts DESC);
      CREATE INDEX IF NOT EXISTS idx_chats_type ON chats(chat_type);
      UPDATE chats SET chat_type = 'channel' WHERE jid LIKE '%@newsletter' AND chat_type != 'channel';
    `);
  }

  public upsertContact(input: {
    jid: string;
    name?: string;
    notify?: string;
    verified_name?: string;
    is_business?: boolean;
  }): void {
    const existing = this.getContact(input.jid);
    const isBiz = input.is_business || Boolean(input.verified_name) || Boolean(existing?.is_business);
    const name = input.name || existing?.name || '';
    const notify = input.notify || existing?.notify || '';
    const verified = input.verified_name || existing?.verified_name || '';

    const stmt = this.db.prepare(`
      INSERT INTO contacts (jid, name, notify, verified_name, is_business, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
        notify = CASE WHEN excluded.notify != '' THEN excluded.notify ELSE contacts.notify END,
        verified_name = CASE WHEN excluded.verified_name != '' THEN excluded.verified_name ELSE contacts.verified_name END,
        is_business = MAX(contacts.is_business, excluded.is_business),
        updated_at = excluded.updated_at
    `);
    stmt.run(input.jid, name, notify, verified, isBiz ? 1 : 0, Date.now());

    if (isBiz && !input.jid.endsWith('@g.us')) {
      this.db
        .prepare(`UPDATE chats SET chat_type = 'business', is_business = 1 WHERE jid = ?`)
        .run(input.jid);
    }
  }

  public getContact(jid: string): ContactRecord | null {
    const row = this.db.prepare('SELECT * FROM contacts WHERE jid = ?').get(jid) as ContactRecord | undefined;
    return row ?? null;
  }

  public resolveDisplayName(jid: string, fallback = ''): string {
    const contact = this.getContact(jid);
    if (contact) {
      if (contact.verified_name) return contact.verified_name;
      if (contact.name) return contact.name;
      if (contact.notify) return contact.notify;
    }
    return fallback || jid.split('@')[0] || jid;
  }

  public inferChatType(jid: string, explicitBusiness = false): ChatType {
    if (jid.endsWith('@newsletter')) return 'channel';
    if (jid.endsWith('@g.us')) return 'group';
    if (explicitBusiness) return 'business';
    const contact = this.getContact(jid);
    if (contact?.is_business) return 'business';
    return 'personal';
  }

  public upsertChat(input: {
    jid: string;
    name?: string;
    chat_type?: ChatType;
    unread_count?: number;
    last_message_ts?: number;
    last_message_preview?: string;
    is_business?: boolean;
  }): void {
    const chatType = input.chat_type ?? this.inferChatType(input.jid, Boolean(input.is_business));
    const isBiz = chatType === 'business' || Boolean(input.is_business);
    const displayName = input.name || this.resolveDisplayName(input.jid);

    const stmt = this.db.prepare(`
      INSERT INTO chats (jid, name, chat_type, unread_count, last_message_ts, last_message_preview, is_business)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = CASE WHEN excluded.name != '' AND excluded.name != excluded.jid THEN excluded.name ELSE chats.name END,
        chat_type = CASE
          WHEN chats.jid LIKE '%@newsletter' THEN 'channel'
          WHEN chats.jid LIKE '%@g.us' THEN 'group'
          WHEN excluded.is_business = 1 OR chats.is_business = 1 THEN 'business'
          ELSE excluded.chat_type
        END,
        unread_count = CASE WHEN excluded.unread_count >= 0 THEN excluded.unread_count ELSE chats.unread_count END,
        last_message_ts = MAX(chats.last_message_ts, excluded.last_message_ts),
        last_message_preview = CASE
          WHEN excluded.last_message_ts >= chats.last_message_ts AND excluded.last_message_preview != ''
          THEN excluded.last_message_preview
          ELSE chats.last_message_preview
        END,
        is_business = MAX(chats.is_business, excluded.is_business)
    `);

    stmt.run(
      input.jid,
      displayName,
      chatType,
      input.unread_count ?? 0,
      input.last_message_ts ?? 0,
      input.last_message_preview ?? '',
      isBiz ? 1 : 0
    );
  }

  public saveMessage(msg: MessageRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO messages (
        id, chat_jid, sender_jid, sender_name, from_me, timestamp,
        message_type, text, quoted_id, sticker_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      msg.id,
      msg.chat_jid,
      msg.sender_jid,
      msg.sender_name,
      msg.from_me,
      msg.timestamp,
      msg.message_type,
      msg.text,
      msg.quoted_id,
      msg.sticker_id
    );

    const preview = msg.text || `[${msg.message_type}]`;
    this.upsertChat({
      jid: msg.chat_jid,
      last_message_ts: msg.timestamp,
      last_message_preview: preview.slice(0, 160),
    });
  }

  public saveStickerBuffer(input: {
    buffer: Buffer;
    mimeType?: string;
    isAnimated?: boolean;
    chatJid?: string;
    messageId?: string;
    label?: string;
  }): StickerRecord {
    const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');
    const existing = this.db
      .prepare('SELECT * FROM stickers WHERE sha256 = ?')
      .get(sha256) as StickerRecord | undefined;

    if (existing) {
      if (input.label && !existing.label) {
        this.db.prepare('UPDATE stickers SET label = ? WHERE id = ?').run(input.label, existing.id);
        existing.label = input.label;
      }
      return existing;
    }

    const id = `stk_${sha256.slice(0, 12)}`;
    const filePath = path.join(this.stickersDir, `${id}.webp`);
    fs.writeFileSync(filePath, input.buffer);

    const record: StickerRecord = {
      id,
      sha256,
      file_path: filePath,
      mime_type: input.mimeType || 'image/webp',
      is_animated: input.isAnimated ? 1 : 0,
      chat_jid: input.chatJid ?? null,
      message_id: input.messageId ?? null,
      label: input.label ?? '',
      created_at: Date.now(),
    };

    this.db
      .prepare(`
        INSERT INTO stickers (id, sha256, file_path, mime_type, is_animated, chat_jid, message_id, label, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.sha256,
        record.file_path,
        record.mime_type,
        record.is_animated,
        record.chat_jid,
        record.message_id,
        record.label,
        record.created_at
      );

    return record;
  }

  public updateStickerLabel(stickerId: string, label: string): boolean {
    const res = this.db.prepare('UPDATE stickers SET label = ? WHERE id = ?').run(label, stickerId);
    return Number(res.changes) > 0;
  }

  public getStickerById(id: string): StickerRecord | null {
    const row = this.db.prepare('SELECT * FROM stickers WHERE id = ?').get(id) as StickerRecord | undefined;
    return row ?? null;
  }

  public listStickers(limit = 30): StickerRecord[] {
    return this.db
      .prepare('SELECT * FROM stickers ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 200))) as unknown as StickerRecord[];
  }

  public listChats(filter: { type?: ChatType | 'all'; limit?: number } = {}): ChatRecord[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 30, 200));
    if (filter.type && filter.type !== 'all') {
      return this.db
        .prepare('SELECT * FROM chats WHERE chat_type = ? ORDER BY last_message_ts DESC LIMIT ?')
        .all(filter.type, limit) as unknown as ChatRecord[];
    }
    return this.db
      .prepare('SELECT * FROM chats ORDER BY last_message_ts DESC LIMIT ?')
      .all(limit) as unknown as ChatRecord[];
  }

  public getMessages(chatJid: string, limit = 30, beforeTs?: number): MessageRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    if (beforeTs !== undefined) {
      return this.db
        .prepare(
          'SELECT * FROM messages WHERE chat_jid = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT ?'
        )
        .all(chatJid, beforeTs, safeLimit) as unknown as MessageRecord[];
    }
    return this.db
      .prepare('SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?')
      .all(chatJid, safeLimit) as unknown as MessageRecord[];
  }

  public getMessageById(id: string): MessageRecord | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRecord | undefined;
    return row ?? null;
  }

  public searchMessages(query: string, chatType: ChatType | 'all' = 'all', limit = 30): Array<MessageRecord & { chat_name: string; chat_type: ChatType }> {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const pattern = `%${query}%`;
    if (chatType !== 'all') {
      return this.db
        .prepare(`
          SELECT m.*, COALESCE(c.name, m.chat_jid) AS chat_name, COALESCE(c.chat_type, 'personal') AS chat_type
          FROM messages m
          LEFT JOIN chats c ON c.jid = m.chat_jid
          WHERE m.text LIKE ? AND COALESCE(c.chat_type, 'personal') = ?
          ORDER BY m.timestamp DESC
          LIMIT ?
        `)
        .all(pattern, chatType, safeLimit) as unknown as Array<MessageRecord & { chat_name: string; chat_type: ChatType }>;
    }
    return this.db
      .prepare(`
        SELECT m.*, COALESCE(c.name, m.chat_jid) AS chat_name, COALESCE(c.chat_type, 'personal') AS chat_type
        FROM messages m
        LEFT JOIN chats c ON c.jid = m.chat_jid
        WHERE m.text LIKE ?
        ORDER BY m.timestamp DESC
        LIMIT ?
      `)
      .all(pattern, safeLimit) as unknown as Array<MessageRecord & { chat_name: string; chat_type: ChatType }>;
  }

  public searchContacts(query: string, limit = 25): ContactRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const pattern = `%${query}%`;
    return this.db
      .prepare(`
        SELECT * FROM contacts
        WHERE name LIKE ? OR notify LIKE ? OR verified_name LIKE ? OR jid LIKE ?
        ORDER BY updated_at DESC
        LIMIT ?
      `)
      .all(pattern, pattern, pattern, pattern, safeLimit) as unknown as ContactRecord[];
  }

  public exportBackup(targetDir: string): { backupDir: string; dbBytes: number; stickerCount: number } {
    const dest = path.resolve(targetDir);
    const destStickers = path.join(dest, 'stickers');
    fs.mkdirSync(destStickers, { recursive: true });

    // Checkpoint WAL before copying so the standalone DB file is complete.
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const dbDest = path.join(dest, 'whatsapp.db');
    fs.copyFileSync(this.dbPath, dbDest);

    let stickerCount = 0;
    if (fs.existsSync(this.stickersDir)) {
      for (const file of fs.readdirSync(this.stickersDir)) {
        if (!file.endsWith('.webp')) continue;
        fs.copyFileSync(path.join(this.stickersDir, file), path.join(destStickers, file));
        stickerCount++;
      }
    }

    const stat = fs.statSync(dbDest);
    return { backupDir: dest, dbBytes: stat.size, stickerCount };
  }

  public checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  }

  public getStats(): { chats: number; messages: number; stickers: number; contacts: number } {
    const chats = (this.db.prepare('SELECT COUNT(*) as c FROM chats').get() as { c: number }).c;
    const messages = (this.db.prepare('SELECT COUNT(*) as c FROM messages').get() as { c: number }).c;
    const stickers = (this.db.prepare('SELECT COUNT(*) as c FROM stickers').get() as { c: number }).c;
    const contacts = (this.db.prepare('SELECT COUNT(*) as c FROM contacts').get() as { c: number }).c;
    return { chats, messages, stickers, contacts };
  }

  public close(): void {
    this.db.close();
  }
}
