// TypeScript | mcp.ts | Node >= 22.5 | MCP tool definitions for personal, business, group messages and stickers

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizeTargetJid, type WhatsAppClient } from './whatsapp.js';
import type { EncryptedHfBackup } from './backup.js';

export function createWhatsAppMcpServer(wa: WhatsAppClient, backup?: EncryptedHfBackup | null): McpServer {
  const server = new McpServer({
    name: 'whatsapp-personal-mcp',
    version: '1.0.0',
  });

  server.tool(
    'whatsapp_status',
    'Get current WhatsApp connection state, paired account info, and local database counts.',
    {},
    async () => {
      const status = wa.getStatus();
      return {
        content: [{ type: 'text', text: JSON.stringify(status, null, 2) }],
      };
    }
  );

  server.tool(
    'whatsapp_pair',
    'Request an 8-digit WhatsApp Linked Devices pairing code for a phone number (no QR scan needed).',
    {
      phoneNumber: z
        .string()
        .describe('Full phone number with country code, digits only (e.g. 919876543210).'),
      resetExisting: z
        .boolean()
        .optional()
        .describe('Set true if previous phone was lost/unlinked and you want to clear old auth first.'),
    },
    async ({ phoneNumber, resetExisting }) => {
      if (resetExisting) {
        wa.resetAuth();
      }
      const code = await wa.requestPairingCode(phoneNumber);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                pairingCode: code,
                instructions:
                  'Open WhatsApp on your phone -> Linked Devices -> Link a Device -> Link with phone number instead -> enter this code.',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'list_chats',
    'List recent WhatsApp chats. Filter by personal, business, group, channel, or all.',
    {
      type: z.enum(['all', 'personal', 'business', 'group', 'channel']).default('all'),
      limit: z.number().int().min(1).max(200).default(30),
    },
    async ({ type, limit }) => {
      const chats = wa.store.listChats({ type, limit });
      return {
        content: [{ type: 'text', text: JSON.stringify(chats, null, 2) }],
      };
    }
  );

  server.tool(
    'get_messages',
    'Read messages from a personal, business, or group chat by phone number or JID.',
    {
      target: z
        .string()
        .describe('Phone number with country code (e.g. 919876543210) or full JID (...@s.whatsapp.net or ...@g.us).'),
      limit: z.number().int().min(1).max(200).default(30),
      beforeTimestampMs: z.number().int().optional(),
    },
    async ({ target, limit, beforeTimestampMs }) => {
      const jid = normalizeTargetJid(target);
      const messages = wa.store.getMessages(jid, limit, beforeTimestampMs);
      return {
        content: [{ type: 'text', text: JSON.stringify({ chatJid: jid, messages }, null, 2) }],
      };
    }
  );

  server.tool(
    'search_messages',
    'Search stored WhatsApp messages across personal, business, group, or channel chats.',
    {
      query: z.string().min(1),
      chatType: z.enum(['all', 'personal', 'business', 'group', 'channel']).default('all'),
      limit: z.number().int().min(1).max(100).default(30),
    },
    async ({ query, chatType, limit }) => {
      const results = wa.store.searchMessages(query, chatType, limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      };
    }
  );

  server.tool(
    'search_contacts',
    'Search saved WhatsApp contacts and business accounts by name or phone number.',
    {
      query: z.string().min(1),
      limit: z.number().int().min(1).max(100).default(25),
    },
    async ({ query, limit }) => {
      const contacts = wa.store.searchContacts(query, limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(contacts, null, 2) }],
      };
    }
  );

  server.tool(
    'send_message',
    'Send a text message or reply to a personal chat, business account, or group.',
    {
      target: z
        .string()
        .describe('Phone number with country code or JID (use ...@g.us for groups, ...@s.whatsapp.net for personal/business).'),
      text: z.string().min(1),
      replyToMessageId: z.string().optional().describe('Optional message ID to quote-reply to.'),
    },
    async ({ target, text, replyToMessageId }) => {
      const result = await wa.sendTextMessage({ target, text, replyToMessageId });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'get_sticker',
    'Inspect a received or saved WhatsApp sticker. Returns the image directly so a vision-capable agent can understand it.',
    {
      stickerId: z.string().describe('Sticker ID from a message (e.g. stk_a1b2c3d4e5f6).'),
      preferPng: z
        .boolean()
        .default(true)
        .describe('Convert WebP to PNG frame via ffmpeg if available for wider vision-model compatibility.'),
    },
    async ({ stickerId, preferPng }) => {
      const { record, base64, mimeType } = await wa.getStickerForVision(stickerId, preferPng);
      return {
        content: [
          {
            type: 'image',
            data: base64,
            mimeType,
          },
          {
            type: 'text',
            text: JSON.stringify(
              {
                id: record.id,
                isAnimated: Boolean(record.is_animated),
                label: record.label,
                chatJid: record.chat_jid,
                messageId: record.message_id,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'label_sticker',
    'Save a short meaning/description label for a sticker after understanding it, so you can search and reuse it later.',
    {
      stickerId: z.string(),
      label: z.string().min(1).max(200),
    },
    async ({ stickerId, label }) => {
      const updated = wa.store.updateStickerLabel(stickerId, label);
      return {
        content: [{ type: 'text', text: JSON.stringify({ stickerId, label, updated }, null, 2) }],
      };
    }
  );

  server.tool(
    'list_stickers',
    'List saved and received stickers with their IDs and labels.',
    {
      limit: z.number().int().min(1).max(200).default(30),
    },
    async ({ limit }) => {
      const stickers = wa.store.listStickers(limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(stickers, null, 2) }],
      };
    }
  );

  server.tool(
    'send_sticker',
    'Send a WhatsApp sticker to a personal, business, or group chat using a saved stickerId, local image path, or base64 image.',
    {
      target: z.string().describe('Phone number with country code or JID.'),
      stickerId: z.string().optional().describe('ID of a previously saved sticker.'),
      filePath: z.string().optional().describe('Path to a .webp, .png, .jpg, or .gif file.'),
      base64Image: z.string().optional().describe('Base64-encoded image (WebP/PNG/JPG).'),
      replyToMessageId: z.string().optional(),
      label: z.string().optional().describe('Optional label to remember this sticker by.'),
    },
    async ({ target, stickerId, filePath, base64Image, replyToMessageId, label }) => {
      const result = await wa.sendSticker({
        target,
        stickerId,
        filePath,
        base64Image,
        replyToMessageId,
        label,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'send_media',
    'Send an image, video, audio/voice note, or document to a personal, business, or group WhatsApp chat from a URL, local filePath, or base64Data.',
    {
      target: z.string().describe('Phone number with country code or JID (...@s.whatsapp.net or ...@g.us).'),
      mediaType: z.enum(['image', 'video', 'audio', 'document']),
      url: z.string().url().optional().describe('Public HTTPS URL of the image/video/audio/file to send.'),
      filePath: z.string().optional().describe('Local file path on the server.'),
      base64Data: z.string().optional().describe('Base64-encoded file bytes.'),
      caption: z.string().optional(),
      mimeType: z.string().optional(),
      fileName: z.string().optional(),
      ptt: z.boolean().optional().describe('For audio: true to send as a WhatsApp voice note.'),
      replyToMessageId: z.string().optional(),
    },
    async (args) => {
      const result = await wa.sendMedia(args);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'get_group_info',
    'Fetch live metadata for a WhatsApp group (subject, description, participants, admins).',
    {
      groupJid: z.string().describe('Group JID ending in @g.us (or group numeric ID).'),
    },
    async ({ groupJid }) => {
      const info = await wa.getGroupInfo(groupJid);
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }
  );

  server.tool(
    'get_business_profile',
    'Check if a contact is a WhatsApp Business account and fetch its business profile details.',
    {
      target: z.string().describe('Phone number with country code or JID.'),
    },
    async ({ target }) => {
      const info = await wa.getBusinessProfile(target);
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }
  );

  server.tool(
    'get_channel_info',
    'Fetch metadata for a WhatsApp Channel by @newsletter JID or channel invite URL (https://whatsapp.com/channel/...) and register it in local chats.',
    {
      channel: z.string().describe('Channel JID (...@newsletter) or invite link (https://whatsapp.com/channel/...).'),
    },
    async ({ channel }) => {
      const info = await wa.getChannelInfo(channel);
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }
  );

  server.tool(
    'get_channel_messages',
    'Fetch recent posts/messages from a WhatsApp Channel by @newsletter JID or channel invite URL.',
    {
      channel: z.string().describe('Channel JID (...@newsletter) or invite link (https://whatsapp.com/channel/...).'),
      count: z.number().int().min(1).max(50).default(20),
    },
    async ({ channel, count }) => {
      const result = await wa.getChannelMessages(channel, count);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'backup_now',
    'Encrypt and upload WhatsApp session keys, chat history, and stickers to the configured Private Hugging Face Dataset.',
    {},
    async () => {
      if (!backup) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                enabled: false,
                message: 'Set HF_TOKEN, HF_DATASET_REPO, and BACKUP_PASSPHRASE to enable encrypted cloud backup.',
              }),
            },
          ],
        };
      }
      const res = await backup.backup(() => wa.store.checkpoint(), true);
      return {
        content: [{ type: 'text', text: JSON.stringify({ enabled: true, ...res }, null, 2) }],
      };
    }
  );

  return server;
}
