// TypeScript | login.ts | Node >= 22.5 | Interactive CLI for QR or 8-digit phone pairing code login

import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';
import qrcode from 'qrcode-terminal';
import { WhatsAppClient } from './whatsapp.js';

async function main(): Promise<void> {
  const authDir = process.env.WA_AUTH_DIR || path.resolve('.auth');
  const dataDir = process.env.WA_DATA_DIR || path.resolve('.data');
  const wa = new WhatsAppClient({ authDir, dataDir });

  const rl = readline.createInterface({ input, output });
  const mode = (await rl.question('Pair via (1) 8-digit phone code or (2) QR code? [1/2]: ')).trim();

  if (mode === '1') {
    const phone = (await rl.question('Phone number with country code (digits only, e.g. 919876543210): ')).trim();
    rl.close();
    const code = await wa.requestPairingCode(phone);
    console.log(`\nPairing Code: ${code}`);
    console.log('Open WhatsApp -> Linked Devices -> Link a Device -> Link with phone number instead.\n');
  } else {
    rl.close();
    await wa.connect((qr) => {
      qrcode.generate(qr, { small: true });
    });
  }

  const check = setInterval(() => {
    const status = wa.getStatus();
    if (status.state === 'connected') {
      clearInterval(check);
      console.log(`Connected as ${status.me?.id}. Auth saved to ${authDir}`);
      void wa.shutdown().then(() => process.exit(0));
    }
  }, 1500);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
