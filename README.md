---
title: WhatsApp Personal MCP
emoji: 💬
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
---

# WhatsApp Personal MCP (Zero-VPS, Zero-Termux, $0)

Personal WhatsApp MCP server for **Muse AI** (and any Streamable HTTP or stdio MCP client) with:
- **Personal, Business, and Group messages** — read, search, send, and quote-reply
- **Stickers** — auto-downloads incoming stickers, returns image frames directly to vision-capable agents (`get_sticker`), lets the agent label/remember stickers (`label_sticker`), and sends stickers (`send_sticker`) from saved IDs, files, or base64 (auto-converts PNG/JPG/GIF to 512×512 WebP via `ffmpeg`)
- **Mobile browser pairing UI (`/pair`)** — link or re-link your WhatsApp account using an **8-digit phone pairing code** directly from your phone browser (no PC, no Termux, no second screen for QR)

## Free Deployment Without VPS or Termux ($0)

Use **Hugging Face Spaces (Docker SDK)** — free tier gives 2 vCPU / 16 GB RAM with no credit card required and exposes HTTPS on port `7860`:

1. Create a new **Private** Hugging Face Space → choose **Docker** (Blank).
2. Upload the contents of `whatsapp-mcp/` (including `Dockerfile`, `package.json`, `package-lock.json`, `tsconfig.json`, and `src/`).
3. In Space **Settings → Variables and secrets**, add a secret:
   - `MCP_AUTH_TOKEN` = any strong random secret you pick (you will paste this into Muse AI and `/pair`).
4. Once the Space builds, open `https://<your-space>.hf.space/pair` on your phone browser:
   - Enter your `MCP_AUTH_TOKEN` and phone number (with country code, digits only).
   - Tap **Get 8-Digit Pairing Code**.
   - In WhatsApp → **Linked Devices → Link a Device → Link with phone number instead** → enter the code.
5. Connect **Muse AI** to your remote MCP endpoint:
   - **URL:** `https://<your-space>.hf.space/mcp`
   - **Header:** `Authorization: Bearer <your-MCP_AUTH_TOKEN>`

> Note: Free Spaces sleep after ~48 hours of zero traffic. A free ping service (like UptimeRobot hitting `/health` every 15 minutes) keeps the container awake.

## If You Lose Your Phone and Switch to a New Device

When you activate your WhatsApp number on a new phone, WhatsApp automatically logs out old Linked Devices on its servers. To reconnect:
1. Open `https://<your-space>.hf.space/pair` on the new phone.
2. Enter your `MCP_AUTH_TOKEN` and phone number.
3. Tap **Reset Old Session & Re-Pair New Phone** and enter the new 8-digit code in WhatsApp.

Your Space URL, Muse AI connection, stored message history, and saved stickers stay intact.

## MCP Tools

| Tool | Purpose |
|---|---|
| `whatsapp_status` | Connection state, paired account, DB stats |
| `whatsapp_pair` | Request 8-digit pairing code (optional reset for new phone) |
| `list_chats` | List chats filtered by `all`, `personal`, `business`, or `group` |
| `get_messages` | Read history for any phone number, business account, or group JID |
| `search_messages` | Search stored messages across all or specific chat types |
| `search_contacts` | Find contacts and business accounts |
| `send_message` | Send text or quote-reply to personal, business, or group chats |
| `get_sticker` | Return decrypted sticker image directly for vision understanding |
| `label_sticker` | Save a meaning/description for a sticker |
| `list_stickers` | List saved stickers and their labels |
| `send_sticker` | Send a sticker by `stickerId`, `filePath`, or `base64Image` |
| `get_group_info` | Fetch group subject, description, participants, and admins |
| `get_business_profile` | Check and fetch WhatsApp Business profile info |

## Local Usage (Optional)

```bash
npm install
npm run build
npm run start:http    # HTTP MCP on http://localhost:7860/mcp + /pair UI
npm run start:stdio   # Local stdio MCP
```
