// TypeScript | index.ts | Node >= 22.5 | Entrypoint supporting stdio MCP, Streamable HTTP MCP, and mobile browser /pair UI

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WhatsAppClient } from './whatsapp.js';
import { createWhatsAppMcpServer } from './mcp.js';
import { EncryptedHfBackup } from './backup.js';

function getArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

function loadOrCreateToken(dataDir: string): string {
  if (process.env.MCP_AUTH_TOKEN && process.env.MCP_AUTH_TOKEN.trim()) {
    return process.env.MCP_AUTH_TOKEN.trim();
  }
  const tokenFile = path.join(dataDir, 'mcp-token.txt');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  }
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  return token;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function renderPairPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>WhatsApp MCP Pairing</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 460px; margin: 24px auto; padding: 0 16px; background: #0f1115; color: #eef2f7; }
    .card { background: #181c24; border: 1px solid #2b3240; border-radius: 12px; padding: 18px; margin-bottom: 16px; }
    input, button { width: 100%; box-sizing: border-box; padding: 12px; border-radius: 8px; border: 1px solid #353f52; font-size: 16px; margin-top: 8px; }
    input { background: #0f1115; color: #fff; }
    button { background: #25d366; color: #0b141a; font-weight: 700; border: none; cursor: pointer; }
    button.secondary { background: #2b3240; color: #eef2f7; }
    .code { font-size: 32px; letter-spacing: 6px; font-weight: 800; text-align: center; padding: 14px; background: #0f1115; border-radius: 8px; margin-top: 12px; color: #25d366; }
    pre { white-space: pre-wrap; word-break: break-word; font-size: 12px; color: #9aa7b8; }
  </style>
</head>
<body>
  <div class="card">
    <h2>WhatsApp Personal MCP</h2>
    <p>Link or re-link your WhatsApp account from any phone browser — no PC or Termux needed.</p>
    <label>MCP Auth Token</label>
    <input id="token" type="password" placeholder="Bearer token" />
    <label>Phone Number (with country code, digits only)</label>
    <input id="phone" type="tel" placeholder="919876543210" />
    <button onclick="pair(false)">Get 8-Digit Pairing Code</button>
    <button class="secondary" onclick="pair(true)">Reset Old Session &amp; Re-Pair New Phone</button>
    <div id="codeBox" class="code" style="display:none"></div>
    <div id="qrWrap" style="display:none; text-align:center; margin-top:14px;">
      <p style="font-size:13px; color:#9aa7b8;">Or scan this QR directly in WhatsApp &rarr; Linked Devices:</p>
      <img id="qrImg" style="background:#fff; padding:10px; border-radius:10px; width:240px; height:240px;" />
    </div>
  </div>
  <div class="card">
    <h3>Live Status &amp; Encrypted Backup</h3>
    <button class="secondary" onclick="refreshStatus()">Refresh Status / Load QR</button>
    <button class="secondary" onclick="backupNow()">Sync Encrypted Backup Now</button>
    <pre id="status">Enter token and tap Refresh Status / Load QR.</pre>
  </div>
  <script>
    const tokenEl = document.getElementById('token');
    const saved = localStorage.getItem('wa_mcp_token');
    if (saved) tokenEl.value = saved;
    tokenEl.addEventListener('change', () => localStorage.setItem('wa_mcp_token', tokenEl.value.trim()));

    async function refreshStatus() {
      const token = tokenEl.value.trim();
      const res = await fetch('/api/status', { headers: { Authorization: 'Bearer ' + token } });
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        const qrWrap = document.getElementById('qrWrap');
        const qrImg = document.getElementById('qrImg');
        if (data.qrDataUrl && data.state === 'qr_ready') {
          qrImg.src = data.qrDataUrl;
          qrWrap.style.display = 'block';
        } else {
          qrWrap.style.display = 'none';
        }
        const { qrDataUrl, latestQr, ...clean } = data;
        document.getElementById('status').textContent = JSON.stringify(clean, null, 2);
      } catch {
        document.getElementById('status').textContent = text;
      }
    }

    async function backupNow() {
      const token = tokenEl.value.trim();
      const res = await fetch('/api/backup', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
      document.getElementById('status').textContent = await res.text();
    }

    async function pair(resetExisting) {
      const token = tokenEl.value.trim();
      const phoneNumber = document.getElementById('phone').value.trim();
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ phoneNumber, resetExisting })
      });
      const data = await res.json();
      if (data.pairingCode) {
        const box = document.getElementById('codeBox');
        box.style.display = 'block';
        box.textContent = data.pairingCode;
      }
      document.getElementById('status').textContent = JSON.stringify(data, null, 2);
    }
  </script>
</body>
</html>`;
}

async function main(): Promise<void> {
  const transportMode = getArg('--transport', process.env.MCP_TRANSPORT || 'http');
  const authDir = process.env.WA_AUTH_DIR || path.resolve('.auth');
  const dataDir = process.env.WA_DATA_DIR || path.resolve('.data');

  const backup = EncryptedHfBackup.fromEnv(authDir, dataDir);
  if (backup) {
    try {
      const restored = await backup.restore();
      console.error('[whatsapp-mcp] Encrypted backup restore:', JSON.stringify(restored));
    } catch (err) {
      console.error('[whatsapp-mcp] Encrypted backup restore error (continuing fresh):', err);
    }
  }

  const wa = new WhatsAppClient({
    authDir,
    dataDir,
    onConnected: () => {
      if (!backup) return;
      // Save newly synced messages quickly after reconnect so short wake windows persist them.
      setTimeout(() => {
        backup
          .backup(() => wa.store.checkpoint(), false)
          .then((res) => {
            if (res.uploaded) {
              console.error(`[whatsapp-mcp] Post-connect backup synced (${res.bytes} bytes).`);
            }
          })
          .catch((err) => console.error('[whatsapp-mcp] Post-connect backup failed:', err));
      }, 20_000);
    },
  });

  if (backup) {
    const syncIntervalMs = Number(process.env.BACKUP_INTERVAL_MS || 180_000);
    backup.startPeriodicSync(syncIntervalMs, () => wa.store.checkpoint());
  }

  // Connect WhatsApp socket in background; pairing can happen via CLI, /pair UI, or whatsapp_pair tool.
  wa.connect().catch((err) => {
    console.error('[whatsapp-mcp] Initial connect error:', err);
  });

  const shutdown = async () => {
    if (backup) {
      backup.stopPeriodicSync();
      try {
        await backup.backup(() => wa.store.checkpoint(), false);
      } catch (err) {
        console.error('[whatsapp-mcp] Shutdown backup error:', err);
      }
    }
    await wa.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  if (transportMode === 'stdio') {
    const server = createWhatsAppMcpServer(wa, backup);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[whatsapp-mcp] Running in stdio mode.');
    return;
  }

  const port = Number(process.env.PORT || getArg('--port', '7860'));
  const host = process.env.HOST || '0.0.0.0';
  const authToken = loadOrCreateToken(dataDir);

  const isAuthorized = (req: http.IncomingMessage): boolean => {
    const header = req.headers.authorization || '';
    return header === `Bearer ${authToken}`;
  };

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      // Health check (unauthenticated for free-tier container health probes)
      if (url.pathname === '/health' && req.method === 'GET') {
        const status = wa.getStatus();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, state: status.state, baileys: '7.2.2', backup: 'utf8', channels: true }));
        return;
      }

      // Mobile-friendly pairing UI
      if ((url.pathname === '/' || url.pathname === '/pair') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderPairPage());
        return;
      }

      // All API and MCP routes require Bearer token
      if (!isAuthorized(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized. Pass Authorization: Bearer <MCP_AUTH_TOKEN>.' }));
        return;
      }

      if (url.pathname === '/api/status' && req.method === 'GET') {
        const status = wa.getStatus();
        const qrDataUrl = status.latestQr
          ? await QRCode.toDataURL(status.latestQr, { width: 260, margin: 1 })
          : null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...status, qrDataUrl }, null, 2));
        return;
      }

      if (url.pathname === '/api/pair' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as { phoneNumber?: string; resetExisting?: boolean };
        if (!body.phoneNumber) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'phoneNumber is required' }));
          return;
        }
        if (body.resetExisting) {
          wa.resetAuth();
        }
        const pairingCode = await wa.requestPairingCode(body.phoneNumber);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ pairingCode, state: wa.getStatus().state }));
        return;
      }

      if (url.pathname === '/api/backup' && req.method === 'POST') {
        if (!backup) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enabled: false,
              error: 'Set HF_TOKEN, HF_DATASET_REPO, and BACKUP_PASSPHRASE to enable encrypted cloud backup.',
            })
          );
          return;
        }
        const result = await backup.backup(() => wa.store.checkpoint(), true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: true, ...result }, null, 2));
        return;
      }

      // Stateless Streamable HTTP MCP endpoint for Muse AI and remote MCP clients
      if (url.pathname === '/mcp') {
        const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
        const mcpServer = createWhatsAppMcpServer(wa, backup);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        res.on('close', () => {
          void transport.close();
          void mcpServer.close();
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  httpServer.listen(port, host, () => {
    console.error(`[whatsapp-mcp] HTTP MCP server listening on http://${host}:${port}`);
    console.error(`[whatsapp-mcp] MCP endpoint: http://${host}:${port}/mcp`);
    console.error(`[whatsapp-mcp] Mobile pairing page: http://${host}:${port}/pair`);
    console.error(`[whatsapp-mcp] Bearer token: ${authToken}`);
  });
}

main().catch((err) => {
  console.error('[whatsapp-mcp] Fatal error:', err);
  process.exit(1);
});
