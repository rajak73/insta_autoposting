import fs from 'node:fs';
import path from 'node:path';
import { hmacSha256Hex } from '../../src/utils/crypto.js';
import { TEST_APP_SECRET } from './config.js';

const DIR = path.resolve('tests/fixtures/webhooks');

export function fixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
}

export function sign(raw: string, secret = TEST_APP_SECRET): string {
  return `sha256=${hmacSha256Hex(secret, raw)}`;
}

/** Deep-clone a fixture with a different message id / text etc. */
export function withMessage(name: string, patch: Record<string, unknown>): unknown {
  const f = fixture(name) as { entry: { messaging: { message: Record<string, unknown> }[] }[] };
  Object.assign(f.entry[0]!.messaging[0]!.message, patch);
  return f;
}

export function withSender(payload: unknown, senderId: string): unknown {
  const f = structuredClone(payload) as { entry: { messaging: { sender: { id: string } }[] }[] };
  f.entry[0]!.messaging[0]!.sender.id = senderId;
  return f;
}
