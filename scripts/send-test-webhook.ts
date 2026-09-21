/**
 * Send a correctly signed webhook to a running local server — exercises the real
 * signature check, parser and pipeline without Meta. Combine with DM_DRY_RUN=true to see
 * the bot's replies in the server log instead of Instagram.
 *
 *   npm run webhook:send-fixture -- --url https://www.instagram.com/reel/<code>/
 *   npm run webhook:send-fixture -- --text "POST 4821"
 *   npm run webhook:send-fixture -- --fixture ig_reel
 *   options: --target http://localhost:3000  --sender <IGSID>
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '../src/config/index.js';
import { hmacSha256Hex } from '../src/utils/crypto.js';

loadDotEnv();
const config = loadConfig();
const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    text: { type: 'string' },
    fixture: { type: 'string' },
    sender: { type: 'string' },
    target: { type: 'string', default: `http://localhost:${config.port}` },
  },
});

const sender = values.sender ?? [...config.instagram.allowedSenderIds][0] ?? '1000000000000001';
const recipient = config.instagram.userId;
const mid = `local-test.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;

let payload: unknown;
if (values.fixture) {
  if (!/^[a-z_]+$/.test(values.fixture)) throw new Error('invalid fixture name');
  const raw = fs.readFileSync(
    path.resolve('tests/fixtures/webhooks', `${values.fixture}.json`),
    'utf8',
  );
  const f = JSON.parse(raw) as {
    entry: {
      id: string;
      messaging?: {
        sender: { id: string };
        recipient: { id: string };
        message?: { mid: string };
      }[];
    }[];
  };
  for (const e of f.entry) {
    e.id = recipient;
    for (const m of e.messaging ?? []) {
      m.sender.id = sender;
      m.recipient.id = recipient;
      if (m.message) m.message.mid = mid;
    }
  }
  payload = f;
} else {
  const text = values.text ?? values.url;
  if (!text) {
    console.error('Provide --url, --text or --fixture');
    process.exit(1);
  }
  payload = {
    object: 'instagram',
    entry: [
      {
        id: recipient,
        time: Date.now(),
        messaging: [
          {
            sender: { id: sender },
            recipient: { id: recipient },
            timestamp: Date.now(),
            message: { mid, text },
          },
        ],
      },
    ],
  };
}

const body = JSON.stringify(payload);
const secret = config.instagram.appSecrets[0]!;
const res = await fetch(new URL('/webhooks/instagram', values.target), {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-hub-signature-256': `sha256=${hmacSha256Hex(secret, body)}`,
  },
  body,
});
console.log(`${res.status} ${await res.text()}  (mid=${mid})`);
