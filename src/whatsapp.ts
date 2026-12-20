// TypeScript | whatsapp.ts | Node >= 22.5 (Windows / Linux / Android Termux) | Baileys Multi-Device WhatsApp client with personal, business, group, and sticker support

import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
  type Contact,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LocalStore, type StickerRecord } from './store.js';

const execFileAsync = promisify(execFile);

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out_needs_repair';

export interface WhatsAppStatus {
  state: ConnectionState;
  me: { id: string; name: string } | null;
  latestQr: string | null;
  lastError: string | null;
  stats: { chats: number; messages: number; stickers: number; contacts: number };
}

export function normalizeTargetJid(input: string): string {
  const trimmed = input.trim();
  if (trimmed.includes('@')) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  if (!digits) {
    throw new Error(`Invalid phone number or JID: "${input}"`);
  }
  return `${digits}@s.whatsapp.net`;
}

function unwrapMessageContent(msg: WAMessage['message']): NonNullable<WAMessage['message']> | null {
  if (!msg) return null;
  if (msg.ephemeralMessage?.message) return unwrapMessageContent(msg.ephemeralMessage.message);
  if (msg.viewOnceMessage?.message) return unwrapMessageContent(msg.viewOnceMessage.message);
  if (msg.viewOnceMessageV2?.message) return unwrapMessageContent(msg.viewOnceMessageV2.message);
  if (msg.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(msg.documentWithCaptionMessage.message);
  }
  return msg;
}

function extractMessageInfo(msg: WAMessage): {
  type: string;
  text: string;
  quotedId: string | null;
  isSticker: boolean;
  isAnimatedSticker: boolean;
  stickerMime: string;
} {
  const content = unwrapMessageContent(msg.message);
  if (!content) {
    return { type: 'unknown', text: '', quotedId: null, isSticker: false, isAnimatedSticker: false, stickerMime: '' };
  }

  const contextInfo =
    content.extendedTextMessage?.contextInfo ??
    content.imageMessage?.contextInfo ??
    content.videoMessage?.contextInfo ??
    content.stickerMessage?.contextInfo ??
    content.documentMessage?.contextInfo ??
    content.audioMessage?.contextInfo ??
    undefined;

  const quotedId = contextInfo?.stanzaId ?? null;

  if (content.conversation) {
    return { type: 'text', text: content.conversation, quotedId, isSticker: false, isAnimatedSticker: false, stickerMime: '' };
  }
  if (content.extendedTextMessage?.text) {
    return {
      type: 'text',
      text: content.extendedTextMessage.text,
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.stickerMessage) {
    return {
      type: 'sticker',
      text: content.stickerMessage.isAnimated ? '[Animated Sticker]' : '[Sticker]',
      quotedId,
      isSticker: true,
      isAnimatedSticker: Boolean(content.stickerMessage.isAnimated),
      stickerMime: content.stickerMessage.mimetype || 'image/webp',
    };
  }
  if (content.imageMessage) {
    return {
      type: 'image',
      text: content.imageMessage.caption || '[Image]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.videoMessage) {
    return {
      type: 'video',
      text: content.videoMessage.caption || '[Video]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.audioMessage) {
    return {
      type: 'audio',
      text: content.audioMessage.ptt ? '[Voice Note]' : '[Audio]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.documentMessage) {
    return {
      type: 'document',
      text: content.documentMessage.caption || `[Document: ${content.documentMessage.fileName || 'file'}]`,
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.buttonsResponseMessage) {
    return {
      type: 'business_button',
      text: content.buttonsResponseMessage.selectedDisplayText || '[Button Reply]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.listResponseMessage) {
    return {
      type: 'business_list',
      text: content.listResponseMessage.title || '[List Reply]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.templateButtonReplyMessage) {
    return {
      type: 'business_template',
      text: content.templateButtonReplyMessage.selectedDisplayText || '[Template Reply]',
      quotedId,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }
  if (content.reactionMessage) {
    return {
      type: 'reaction',
      text: `[Reaction: ${content.reactionMessage.text || ''}]`,
      quotedId: content.reactionMessage.key?.id ?? null,
      isSticker: false,
      isAnimatedSticker: false,
      stickerMime: '',
    };
  }

  return {
    type: Object.keys(content)[0] || 'unknown',
    text: '',
    quotedId,
    isSticker: false,
    isAnimatedSticker: false,
    stickerMime: '',
  };
}

export class WhatsAppClient {
  private sock: WASocket | null = null;
  private state: ConnectionState = 'disconnected';
  private latestQr: string | null = null;
  private lastError: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private shouldReconnect = true;
  private readonly rawMessageCache = new Map<string, WAMessage>();
  private readonly logger = pino({ level: 'silent' });
  public readonly authDir: string;
  public readonly store: LocalStore;
  private onConnectedCallback?: () => void;

  constructor(options: { authDir: string; dataDir: string; onConnected?: () => void }) {
    this.authDir = path.resolve(options.authDir);
    fs.mkdirSync(this.authDir, { recursive: true });
    this.store = new LocalStore(options.dataDir);
    this.onConnectedCallback = options.onConnected;
  }

  public getStatus(): WhatsAppStatus {
    const me = this.sock?.user
      ? { id: jidNormalizedUser(this.sock.user.id), name: this.sock.user.name || '' }
      : null;
    return {
      state: this.state,
      me,
      latestQr: this.latestQr,
      lastError: this.lastError,
      stats: this.store.getStats(),
    };
  }

  public async connect(onQr?: (qr: string) => void): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.shouldReconnect = true;
    this.state = 'connecting';
    this.lastError = null;

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: this.logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.latestQr = qr;
        this.state = 'qr_ready';
        if (onQr) onQr(qr);
      }

      if (connection === 'open') {
        this.state = 'connected';
        this.latestQr = null;
        this.lastError = null;
        console.error(`[whatsapp-mcp] Connected as ${sock.user?.id || 'unknown'}`);
        if (this.onConnectedCallback) {
          this.onConnectedCallback();
        }
        // Subscribe to updates for any known channels in SQLite
        for (const ch of this.store.listChats({ type: 'channel', limit: 50 })) {
          sock.subscribeNewsletterUpdates(ch.jid).catch(() => {});
        }
      } else if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        this.lastError = lastDisconnect?.error?.message || `Closed (${statusCode ?? 'unknown'})`;

        if (loggedOut) {
          this.state = 'logged_out_needs_repair';
          this.shouldReconnect = false;
          console.error(
            '[whatsapp-mcp] Session logged out (device unlinked or phone changed). Run pairing again to reconnect.'
          );
        } else if (this.shouldReconnect) {
          this.state = 'disconnected';
          const delayMs = statusCode === DisconnectReason.restartRequired ? 500 : 3000;
          console.error(`[whatsapp-mcp] Disconnected (${this.lastError}). Reconnecting in ${delayMs}ms...`);
          this.reconnectTimer = setTimeout(() => {
            this.connect(onQr).catch((err) => {
              this.lastError = String(err);
              console.error('[whatsapp-mcp] Reconnect failed:', err);
            });
          }, delayMs);
        } else {
          this.state = 'disconnected';
        }
      }
    });

    sock.ev.on('contacts.upsert', (contacts) => this.ingestContacts(contacts));
    sock.ev.on('contacts.update', (contacts) => this.ingestContacts(contacts as Contact[]));

    sock.ev.on('chats.upsert', (chats) => {
      for (const chat of chats) {
        if (!chat.id || chat.id === 'status@broadcast') continue;
        this.store.upsertChat({
          jid: chat.id,
          name: chat.name || undefined,
          unread_count: chat.unreadCount ?? 0,
          last_message_ts: Number(chat.conversationTimestamp || 0) * 1000,
        });
      }
    });

    sock.ev.on('messaging-history.set', ({ chats, contacts, messages }) => {
      if (contacts?.length) this.ingestContacts(contacts);
      for (const chat of chats || []) {
        if (!chat.id || chat.id === 'status@broadcast') continue;
        this.store.upsertChat({
          jid: chat.id,
          name: chat.name || undefined,
          unread_count: chat.unreadCount ?? 0,
          last_message_ts: Number(chat.conversationTimestamp || 0) * 1000,
        });
      }
      for (const msg of messages || []) {
        void this.ingestMessage(msg, false);
      }
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        void this.ingestMessage(msg, true);
      }
    });
  }

  public async requestPairingCode(phoneNumber: string): Promise<string> {
    const digits = phoneNumber.replace(/[^\d]/g, '').replace(/^0+/, '');
    if (digits.length < 8) {
      throw new Error('Provide a full phone number with country code (digits only, no + or leading 0).');
    }

    if (this.sock?.authState.creds.registered && this.state === 'connected') {
      throw new Error('Already paired. Tap Reset Old Session & Re-Pair if you want to link a new phone.');
    }

    // If not connected (e.g. previous pairing attempt failed or logged out), clear stale unregistered auth cleanly.
    this.resetAuth();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve();
        }
      }, 6000);

      this.connect(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      }).catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    const activeSock = this.sock as WASocket | null;
    if (!activeSock) {
      throw new Error('Socket failed to initialize.');
    }

    const rawCode = await activeSock.requestPairingCode(digits);
    return rawCode.match(/.{1,4}/g)?.join('-') ?? rawCode;
  }

  public resetAuth(): void {
    this.shouldReconnect = false;
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    if (fs.existsSync(this.authDir)) {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
    fs.mkdirSync(this.authDir, { recursive: true });
    this.state = 'disconnected';
    this.latestQr = null;
    this.lastError = null;
  }

  private ingestContacts(contacts: Partial<Contact>[]): void {
    for (const c of contacts) {
      if (!c.id || c.id === 'status@broadcast') continue;
      this.store.upsertContact({
        jid: c.id,
        name: c.name || undefined,
        notify: c.notify || undefined,
        verified_name: c.verifiedName || undefined,
        is_business: Boolean(c.verifiedName),
      });
    }
  }

  private cacheRawMessage(msg: WAMessage): void {
    const id = msg.key.id;
    if (!id) return;
    this.rawMessageCache.set(id, msg);
    if (this.rawMessageCache.size > 500) {
      const oldestKey = this.rawMessageCache.keys().next().value;
      if (oldestKey) this.rawMessageCache.delete(oldestKey);
    }
  }

  private async ingestMessage(msg: WAMessage, downloadStickers: boolean): Promise<void> {
    const chatJid = msg.key.remoteJid;
    const msgId = msg.key.id;
    if (!chatJid || !msgId || chatJid === 'status@broadcast') return;

    this.cacheRawMessage(msg);

    const isGroup = chatJid.endsWith('@g.us');
    const senderJid = msg.key.fromMe
      ? this.sock?.user?.id
        ? jidNormalizedUser(this.sock.user.id)
        : 'me'
      : isGroup
        ? msg.key.participant || chatJid
        : chatJid;

    if (msg.pushName && !msg.key.fromMe) {
      this.store.upsertContact({
        jid: senderJid,
        notify: msg.pushName,
        verified_name: msg.verifiedBizName || undefined,
        is_business: Boolean(msg.verifiedBizName),
      });
    }

    const senderName = msg.key.fromMe
      ? 'Me'
      : msg.verifiedBizName || msg.pushName || this.store.resolveDisplayName(senderJid);

    const info = extractMessageInfo(msg);
    const tsSec = Number(msg.messageTimestamp || Math.floor(Date.now() / 1000));
    const timestamp = tsSec > 1e12 ? tsSec : tsSec * 1000;

    let stickerId: string | null = null;
    if (info.isSticker && downloadStickers && this.sock) {
      try {
        const buffer = (await downloadMediaMessage(
          msg,
          'buffer',
          {},
          { logger: this.logger, reuploadRequest: this.sock.updateMediaMessage }
        )) as Buffer;

        const saved = this.store.saveStickerBuffer({
          buffer,
          mimeType: info.stickerMime,
          isAnimated: info.isAnimatedSticker,
          chatJid,
          messageId: msgId,
        });
        stickerId = saved.id;
      } catch (err) {
        console.error(`[whatsapp-mcp] Failed to download sticker ${msgId}:`, err);
      }
    }

    this.store.saveMessage({
      id: msgId,
      chat_jid: chatJid,
      sender_jid: senderJid,
      sender_name: senderName,
      from_me: msg.key.fromMe ? 1 : 0,
      timestamp,
      message_type: info.type,
      text: info.text,
      quoted_id: info.quotedId,
      sticker_id: stickerId,
    });
  }

  private requireConnected(): WASocket {
    if (!this.sock || this.state !== 'connected') {
      throw new Error(
        `WhatsApp is not connected (state: ${this.state}). Check whatsapp_status or run pairing.`
      );
    }
    return this.sock;
  }

  public async sendTextMessage(input: {
    target: string;
    text: string;
    replyToMessageId?: string;
  }): Promise<{ messageId: string; chatJid: string; timestamp: number }> {
    const sock = this.requireConnected();
    const jid = normalizeTargetJid(input.target);
    const quoted = input.replyToMessageId ? this.rawMessageCache.get(input.replyToMessageId) : undefined;

    const sent = await sock.sendMessage(jid, { text: input.text }, quoted ? { quoted } : undefined);
    const messageId = sent?.key.id || `local_${Date.now()}`;
    const timestamp = Date.now();

    this.store.saveMessage({
      id: messageId,
      chat_jid: jid,
      sender_jid: sock.user?.id ? jidNormalizedUser(sock.user.id) : 'me',
      sender_name: 'Me',
      from_me: 1,
      timestamp,
      message_type: 'text',
      text: input.text,
      quoted_id: input.replyToMessageId ?? null,
      sticker_id: null,
    });

    return { messageId, chatJid: jid, timestamp };
  }

  public async getStickerForVision(
    stickerId: string,
    preferPng = false
  ): Promise<{ record: StickerRecord; base64: string; mimeType: string }> {
    const record = this.store.getStickerById(stickerId);
    if (!record || !fs.existsSync(record.file_path)) {
      throw new Error(`Sticker not found: ${stickerId}`);
    }

    if (preferPng) {
      const pngBuffer = await this.tryConvertToPng(record.file_path);
      if (pngBuffer) {
        return { record, base64: pngBuffer.toString('base64'), mimeType: 'image/png' };
      }
    }

    const raw = fs.readFileSync(record.file_path);
    return { record, base64: raw.toString('base64'), mimeType: 'image/webp' };
  }

  private async tryConvertToPng(inputPath: string): Promise<Buffer | null> {
    const outPath = path.join(os.tmpdir(), `wa_stk_${Date.now()}_${Math.random().toString(36).slice(2)}.png`);
    try {
      await execFileAsync('ffmpeg', ['-y', '-i', inputPath, '-vframes', '1', outPath]);
      const buf = fs.readFileSync(outPath);
      fs.unlinkSync(outPath);
      return buf;
    } catch {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      return null;
    }
  }

  private async convertToStickerWebp(inputBuffer: Buffer, extHint: string): Promise<Buffer> {
    // Check RIFF....WEBP magic bytes; if already WebP, send directly with zero external tools.
    if (
      inputBuffer.length >= 12 &&
      inputBuffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      inputBuffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return inputBuffer;
    }

    const tmpIn = path.join(os.tmpdir(), `wa_in_${Date.now()}${extHint || '.png'}`);
    const tmpOut = path.join(os.tmpdir(), `wa_out_${Date.now()}.webp`);
    fs.writeFileSync(tmpIn, inputBuffer);

    try {
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        tmpIn,
        '-vf',
        'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000',
        '-vcodec',
        'libwebp',
        '-lossless',
        '0',
        '-q:v',
        '75',
        '-loop',
        '0',
        '-an',
        '-vsync',
        '0',
        tmpOut,
      ]);
      return fs.readFileSync(tmpOut);
    } catch (err) {
      throw new Error(
        `Non-WebP image requires ffmpeg on PATH to convert to a 512x512 WhatsApp sticker (Termux: pkg install ffmpeg). Details: ${String(err)}`
      );
    } finally {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    }
  }

  public async sendSticker(input: {
    target: string;
    stickerId?: string;
    filePath?: string;
    base64Image?: string;
    replyToMessageId?: string;
    label?: string;
  }): Promise<{ messageId: string; chatJid: string; stickerId: string }> {
    const sock = this.requireConnected();
    const jid = normalizeTargetJid(input.target);

    let webpBuffer: Buffer;
    let savedRecord: StickerRecord;

    if (input.stickerId) {
      const existing = this.store.getStickerById(input.stickerId);
      if (!existing || !fs.existsSync(existing.file_path)) {
        throw new Error(`Saved sticker not found: ${input.stickerId}`);
      }
      webpBuffer = fs.readFileSync(existing.file_path);
      savedRecord = existing;
    } else if (input.filePath) {
      const resolved = path.resolve(input.filePath);
      if (!fs.existsSync(resolved)) {
        throw new Error(`File not found: ${resolved}`);
      }
      const raw = fs.readFileSync(resolved);
      webpBuffer = await this.convertToStickerWebp(raw, path.extname(resolved));
      savedRecord = this.store.saveStickerBuffer({ buffer: webpBuffer, label: input.label });
    } else if (input.base64Image) {
      const cleaned = input.base64Image.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      const raw = Buffer.from(cleaned, 'base64');
      webpBuffer = await this.convertToStickerWebp(raw, '.png');
      savedRecord = this.store.saveStickerBuffer({ buffer: webpBuffer, label: input.label });
    } else {
      throw new Error('Provide one of stickerId, filePath, or base64Image.');
    }

    const quoted = input.replyToMessageId ? this.rawMessageCache.get(input.replyToMessageId) : undefined;
    const sent = await sock.sendMessage(jid, { sticker: webpBuffer }, quoted ? { quoted } : undefined);
    const messageId = sent?.key.id || `local_stk_${Date.now()}`;

    this.store.saveMessage({
      id: messageId,
      chat_jid: jid,
      sender_jid: sock.user?.id ? jidNormalizedUser(sock.user.id) : 'me',
      sender_name: 'Me',
      from_me: 1,
      timestamp: Date.now(),
      message_type: 'sticker',
      text: savedRecord.label ? `[Sticker: ${savedRecord.label}]` : '[Sticker]',
      quoted_id: input.replyToMessageId ?? null,
      sticker_id: savedRecord.id,
    });

    return { messageId, chatJid: jid, stickerId: savedRecord.id };
  }

  public async sendMedia(input: {
    target: string;
    mediaType: 'image' | 'video' | 'audio' | 'document';
    url?: string;
    filePath?: string;
    base64Data?: string;
    caption?: string;
    mimeType?: string;
    fileName?: string;
    ptt?: boolean;
    replyToMessageId?: string;
  }): Promise<{ messageId: string; chatJid: string; mediaType: string }> {
    const sock = this.requireConnected();
    const jid = normalizeTargetJid(input.target);

    let buffer: Buffer;
    let inferredName = input.fileName || '';
    if (input.url) {
      const res = await fetch(input.url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`Failed to fetch media URL (${res.status}): ${input.url}`);
      buffer = Buffer.from(await res.arrayBuffer());
      if (!inferredName) {
        inferredName = path.basename(new URL(input.url).pathname) || `media.${input.mediaType}`;
      }
    } else if (input.filePath) {
      const resolved = path.resolve(input.filePath);
      if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
      buffer = fs.readFileSync(resolved);
      if (!inferredName) inferredName = path.basename(resolved);
    } else if (input.base64Data) {
      const cleaned = input.base64Data.replace(/^data:[^;]+;base64,/, '');
      buffer = Buffer.from(cleaned, 'base64');
      if (!inferredName) inferredName = `media.${input.mediaType}`;
    } else {
      throw new Error('Provide one of url, filePath, or base64Data.');
    }

    const quoted = input.replyToMessageId ? this.rawMessageCache.get(input.replyToMessageId) : undefined;
    let payload: Parameters<WASocket['sendMessage']>[1];
    if (input.mediaType === 'image') {
      payload = { image: buffer, caption: input.caption, mimetype: input.mimeType };
    } else if (input.mediaType === 'video') {
      payload = { video: buffer, caption: input.caption, mimetype: input.mimeType || 'video/mp4' };
    } else if (input.mediaType === 'audio') {
      payload = {
        audio: buffer,
        mimetype: input.mimeType || 'audio/mp4',
        ptt: Boolean(input.ptt),
      };
    } else {
      payload = {
        document: buffer,
        mimetype: input.mimeType || 'application/octet-stream',
        fileName: inferredName || 'file',
        caption: input.caption,
      };
    }

    const sent = await sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
    const messageId = sent?.key.id || `local_media_${Date.now()}`;

    this.store.saveMessage({
      id: messageId,
      chat_jid: jid,
      sender_jid: sock.user?.id ? jidNormalizedUser(sock.user.id) : 'me',
      sender_name: 'Me',
      from_me: 1,
      timestamp: Date.now(),
      message_type: input.mediaType,
      text: input.caption || `[${input.mediaType}]`,
      quoted_id: input.replyToMessageId ?? null,
      sticker_id: null,
    });

    return { messageId, chatJid: jid, mediaType: input.mediaType };
  }

  public async getGroupInfo(groupJid: string): Promise<{
    jid: string;
    subject: string;
    description: string;
    owner: string | null;
    participantCount: number;
    participants: Array<{ jid: string; name: string; admin: string | null }>;
  }> {
    const sock = this.requireConnected();
    const jid = groupJid.endsWith('@g.us') ? groupJid : `${groupJid}@g.us`;
    const meta = await sock.groupMetadata(jid);

    this.store.upsertChat({
      jid: meta.id,
      name: meta.subject,
      chat_type: 'group',
    });

    return {
      jid: meta.id,
      subject: meta.subject,
      description: meta.desc || '',
      owner: meta.owner || null,
      participantCount: meta.participants.length,
      participants: meta.participants.map((p) => ({
        jid: p.id,
        name: this.store.resolveDisplayName(p.id),
        admin: p.admin || null,
      })),
    };
  }

  public async getBusinessProfile(target: string): Promise<{
    jid: string;
    isBusiness: boolean;
    profile: Record<string, unknown> | null;
  }> {
    const sock = this.requireConnected();
    const jid = normalizeTargetJid(target);
    const profile = await sock.getBusinessProfile(jid);
    const isBusiness = Boolean(profile);
    if (isBusiness) {
      this.store.upsertContact({ jid, is_business: true });
    }
    return {
      jid,
      isBusiness,
      profile: profile ? (profile as unknown as Record<string, unknown>) : null,
    };
  }

  private parseChannelInput(input: string): { type: 'jid' | 'invite'; key: string } {
    const trimmed = input.trim();
    if (trimmed.endsWith('@newsletter')) {
      return { type: 'jid', key: trimmed };
    }
    const urlMatch = trimmed.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
    if (urlMatch) {
      return { type: 'invite', key: urlMatch[1] };
    }
    if (/^\d+$/.test(trimmed)) {
      return { type: 'jid', key: `${trimmed}@newsletter` };
    }
    return { type: 'invite', key: trimmed };
  }

  public async getChannelInfo(channelOrInvite: string): Promise<Record<string, unknown>> {
    const sock = this.requireConnected();
    const parsed = this.parseChannelInput(channelOrInvite);
    const meta = await sock.newsletterMetadata(parsed.type, parsed.key);
    if (!meta) {
      throw new Error(`Channel not found: ${channelOrInvite}`);
    }
    const jid = meta.id;
    const name =
      (meta as unknown as { name?: string; thread_metadata?: { name?: { text?: string } } }).name ||
      (meta as unknown as { thread_metadata?: { name?: { text?: string } } }).thread_metadata?.name?.text ||
      jid;

    this.store.upsertChat({
      jid,
      name,
      chat_type: 'channel',
    });

    sock.subscribeNewsletterUpdates(jid).catch(() => {});

    return meta as unknown as Record<string, unknown>;
  }

  public async getChannelMessages(
    channelOrInvite: string,
    count = 20
  ): Promise<{ channelJid: string; count: number; messages: Array<{ id: string; timestamp: number; text: string; type: string }> }> {
    const sock = this.requireConnected();
    const parsed = this.parseChannelInput(channelOrInvite);
    let channelJid = parsed.key;
    if (parsed.type === 'invite') {
      const meta = await this.getChannelInfo(channelOrInvite);
      channelJid = String(meta.id || '');
      if (!channelJid) throw new Error(`Could not resolve channel JID from invite: ${channelOrInvite}`);
    }

    const safeCount = Math.max(1, Math.min(count, 50));
    const node = await sock.newsletterFetchMessages(channelJid, safeCount, 0, 0);
    const parsedMessages: Array<{ id: string; timestamp: number; text: string; type: string }> = [];

    const collectNodes = (n: unknown): void => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const item of n) collectNodes(item);
        return;
      }
      const bin = n as { tag?: string; attrs?: Record<string, string>; content?: unknown };
      if (bin.tag === 'message' && bin.attrs) {
        const id = bin.attrs.server_id || bin.attrs.id || `ch_${Date.now()}_${parsedMessages.length}`;
        const tsSec = Number(bin.attrs.t || 0);
        const timestamp = tsSec > 1e12 ? tsSec : tsSec * 1000;
        let text = '';
        let type = bin.attrs.type || 'channel_post';

        // Extract readable text from protobuf payload or child plaintext nodes if present
        const findText = (c: unknown): void => {
          if (!c) return;
          if (typeof c === 'string') {
            if (c.trim()) text = text ? `${text} ${c.trim()}` : c.trim();
            return;
          }
          if (Buffer.isBuffer(c) || c instanceof Uint8Array) {
            const raw = Buffer.from(c).toString('utf8');
            const printable = raw.replace(/[^\x20-\x7E\n\u00A0-\uFFFF]+/g, ' ').replace(/\s+/g, ' ').trim();
            if (printable.length > text.length) text = printable;
            return;
          }
          if (Array.isArray(c)) {
            for (const item of c) findText(item);
            return;
          }
          if (typeof c === 'object') {
            const child = c as { tag?: string; attrs?: Record<string, string>; content?: unknown };
            if (child.tag === 'plaintext' || child.tag === 'body' || child.tag === 'caption') {
              findText(child.content);
            } else if (child.content) {
              findText(child.content);
            }
          }
        };
        findText(bin.content);

        parsedMessages.push({
          id: `${channelJid}:${id}`,
          timestamp: timestamp || Date.now(),
          text: text || `[${type}]`,
          type,
        });

        this.store.saveMessage({
          id: `${channelJid}:${id}`,
          chat_jid: channelJid,
          sender_jid: channelJid,
          sender_name: this.store.resolveDisplayName(channelJid),
          from_me: 0,
          timestamp: timestamp || Date.now(),
          message_type: type,
          text: text || `[${type}]`,
          quoted_id: null,
          sticker_id: null,
        });
        return;
      }
      if (bin.content) collectNodes(bin.content);
    };

    collectNodes(node);
    parsedMessages.sort((a, b) => b.timestamp - a.timestamp);

    return { channelJid, count: parsedMessages.length, messages: parsedMessages };
  }

  public async shutdown(): Promise<void> {
    this.shouldReconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }
    this.store.close();
  }
}
