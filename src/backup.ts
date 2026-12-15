// TypeScript | backup.ts | Node >= 22.5 | AES-256-GCM encrypted backup/restore of .auth and .data to a Private Hugging Face Dataset

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('WAMCP1', 'ascii'); // 6 bytes
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;

interface PackedFile {
  relPath: string;
  dataBase64: string;
}

interface StateBundle {
  version: 1;
  createdAt: number;
  authFiles: PackedFile[];
  dataFiles: PackedFile[];
}

export interface BackupConfig {
  hfToken: string;
  datasetRepo: string; // e.g. "username/whatsapp-mcp-state"
  passphrase: string;
  authDir: string;
  dataDir: string;
  remotePath?: string;
}

function walkFiles(baseDir: string, currentDir = baseDir): PackedFile[] {
  if (!fs.existsSync(currentDir)) return [];
  const out: PackedFile[] = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(baseDir, full));
    } else if (entry.isFile()) {
      // Skip SQLite WAL/SHM sidecars and local token file
      if (entry.name.endsWith('-wal') || entry.name.endsWith('-shm') || entry.name === 'mcp-token.txt') {
        continue;
      }
      const relPath = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({
        relPath,
        dataBase64: fs.readFileSync(full).toString('base64'),
      });
    }
  }
  return out;
}

function writeFiles(baseDir: string, files: PackedFile[]): void {
  fs.mkdirSync(baseDir, { recursive: true });
  for (const file of files) {
    const safeRel = path.normalize(file.relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const dest = path.join(baseDir, safeRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(file.dataBase64, 'base64'));
  }
}

export function encryptBuffer(plaintext: Buffer, passphrase: string): Buffer {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const compressed = zlib.gzipSync(plaintext, { level: 6 });

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([MAGIC, salt, iv, tag, encrypted]);
}

export function decryptBuffer(blob: Buffer, passphrase: string): Buffer {
  const headerLen = MAGIC.length + SALT_LEN + IV_LEN + TAG_LEN;
  if (blob.length <= headerLen) {
    throw new Error('Encrypted backup blob is truncated or invalid.');
  }
  if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Invalid encrypted backup header.');
  }

  let offset = MAGIC.length;
  const salt = blob.subarray(offset, offset + SALT_LEN);
  offset += SALT_LEN;
  const iv = blob.subarray(offset, offset + IV_LEN);
  offset += IV_LEN;
  const tag = blob.subarray(offset, offset + TAG_LEN);
  offset += TAG_LEN;
  const ciphertext = blob.subarray(offset);

  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return zlib.gunzipSync(compressed);
}

export class EncryptedHfBackup {
  private readonly cfg: Required<BackupConfig>;
  private lastUploadedHash = '';
  private timer: NodeJS.Timeout | null = null;
  private uploading = false;

  constructor(cfg: BackupConfig) {
    this.cfg = {
      ...cfg,
      remotePath: cfg.remotePath || 'state.enc.txt',
    };
  }

  public static fromEnv(authDir: string, dataDir: string): EncryptedHfBackup | null {
    const hfToken = process.env.HF_TOKEN?.trim();
    const datasetRepo = process.env.HF_DATASET_REPO?.trim();
    const passphrase = process.env.BACKUP_PASSPHRASE?.trim() || process.env.MCP_AUTH_TOKEN?.trim();

    if (!hfToken || !datasetRepo || !passphrase) {
      return null;
    }

    return new EncryptedHfBackup({
      hfToken,
      datasetRepo,
      passphrase,
      authDir,
      dataDir,
    });
  }

  public async restore(): Promise<{ restored: boolean; authCount: number; dataCount: number; reason?: string }> {
    const url = `https://huggingface.co/datasets/${this.cfg.datasetRepo}/resolve/main/${this.cfg.remotePath}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.cfg.hfToken}` },
      redirect: 'follow',
    });

    if (res.status === 404) {
      return { restored: false, authCount: 0, dataCount: 0, reason: 'No existing backup found yet (fresh start).' };
    }
    if (!res.ok) {
      throw new Error(`HF restore failed (${res.status}): ${await res.text()}`);
    }

    const rawText = (await res.text()).trim();
    const blob = Buffer.from(rawText, 'base64');
    const plaintext = decryptBuffer(blob, this.cfg.passphrase);
    const bundle = JSON.parse(plaintext.toString('utf8')) as StateBundle;

    writeFiles(this.cfg.authDir, bundle.authFiles || []);
    writeFiles(this.cfg.dataDir, bundle.dataFiles || []);

    this.lastUploadedHash = crypto.createHash('sha256').update(plaintext).digest('hex');

    return {
      restored: true,
      authCount: bundle.authFiles?.length || 0,
      dataCount: bundle.dataFiles?.length || 0,
    };
  }

  public async backup(
    prepareBeforeRead?: () => void,
    force = false
  ): Promise<{ uploaded: boolean; bytes: number; authCount: number; dataCount: number }> {
    if (this.uploading) {
      return { uploaded: false, bytes: 0, authCount: 0, dataCount: 0 };
    }
    this.uploading = true;

    try {
      if (prepareBeforeRead) prepareBeforeRead();

      const authFiles = walkFiles(this.cfg.authDir);
      const dataFiles = walkFiles(this.cfg.dataDir);
      const bundle: StateBundle = {
        version: 1,
        createdAt: Date.now(),
        authFiles,
        dataFiles,
      };

      const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
      const contentHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ authFiles, dataFiles }))
        .digest('hex');

      if (!force && contentHash === this.lastUploadedHash) {
        return { uploaded: false, bytes: 0, authCount: authFiles.length, dataCount: dataFiles.length };
      }

      const encrypted = encryptBuffer(plaintext, this.cfg.passphrase);
      // Store as pure ASCII base64 text so Hugging Face Hub accepts it without Xet/LFS binary rules.
      const asciiBase64 = encrypted.toString('base64');

      // Hugging Face Hub NDJSON commit API
      const ndjson = [
        JSON.stringify({
          key: 'header',
          value: { summary: `Encrypted WhatsApp MCP backup (${new Date().toISOString()})` },
        }),
        JSON.stringify({
          key: 'file',
          value: {
            content: asciiBase64,
            path: this.cfg.remotePath,
            encoding: 'utf-8',
          },
        }),
      ].join('\n');

      const commitUrl = `https://huggingface.co/api/datasets/${this.cfg.datasetRepo}/commit/main`;
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.cfg.hfToken}`,
          'Content-Type': 'application/x-ndjson',
        },
        body: ndjson,
      });

      if (!res.ok) {
        throw new Error(`HF backup commit failed (${res.status}): ${await res.text()}`);
      }

      this.lastUploadedHash = contentHash;
      return {
        uploaded: true,
        bytes: encrypted.length,
        authCount: authFiles.length,
        dataCount: dataFiles.length,
      };
    } finally {
      this.uploading = false;
    }
  }

  public startPeriodicSync(intervalMs: number, prepareBeforeRead?: () => void): void {
    this.stopPeriodicSync();
    this.timer = setInterval(() => {
      this.backup(prepareBeforeRead, false)
        .then((res) => {
          if (res.uploaded) {
            console.error(
              `[whatsapp-mcp] Encrypted backup synced (${res.bytes} bytes, ${res.authCount} auth / ${res.dataCount} data files).`
            );
          }
        })
        .catch((err) => {
          console.error('[whatsapp-mcp] Periodic backup failed:', err);
        });
    }, intervalMs);
  }

  public stopPeriodicSync(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
