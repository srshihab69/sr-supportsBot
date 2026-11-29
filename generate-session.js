'use strict';
// Run LOCALLY (not on Render):  npm install && TG_API_ID=123 TG_API_HASH=abc npm run session
// Paste the printed string into TG_SESSION_STRING on Render.
// Use an account that is a MEMBER of every private channel you want real views for.
try { require('dotenv').config(); } catch (_) {}
const readline = require('readline');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));

(async () => {
  const apiId = Number(process.env.TG_API_ID);
  const apiHash = process.env.TG_API_HASH;
  if (!apiId || !apiHash) { console.error('Set TG_API_ID and TG_API_HASH first.'); process.exit(1); }
  const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
  await client.start({
    phoneNumber: () => ask('Phone number (with country code): '),
    password: () => ask('2FA password (blank if none): '),
    phoneCode: () => ask('Code sent by Telegram: '),
    onError: (e) => console.error(e),
  });
  console.log('\nTG_SESSION_STRING=' + client.session.save() + '\n');
  console.log('Keep this secret: it grants full access to that Telegram account.');
  await client.disconnect();
  rl.close();
  process.exit(0);
})();
