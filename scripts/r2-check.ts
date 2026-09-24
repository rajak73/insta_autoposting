/**
 * Real Cloudflare R2 integration check (needs only the R2_* variables):
 *   1. upload a small random text object → presign → fetch WITHOUT credentials → compare → delete → confirm gone
 *   2. same with a short generated MP4, verifying Meta-relevant headers
 *      (Content-Type: video/mp4, Content-Length, Accept-Ranges, 206 on a Range request)
 *
 *   npm run r2:check
 *
 * Signed URLs are printed without their query string. Objects live under <prefix>/smoke/ and are
 * always deleted, even on failure.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDotEnv } from '../src/config/index.js';
import { R2ObjectStorage } from '../src/services/storage/objectStorage.js';
import { createLogger } from '../src/utils/logger.js';
import { stripUrlQuery } from '../src/utils/redact.js';

loadDotEnv();
const e = (k: string) => process.env[k]?.trim() ?? '';
const missing = [
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
].filter((k) => !e(k));
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(', ')}`);
  process.exit(1);
}
const prefix = e('R2_KEY_PREFIX') || 'reel-bot';
const storage = new R2ObjectStorage(
  {
    accountId: e('R2_ACCOUNT_ID'),
    accessKeyId: e('R2_ACCESS_KEY_ID'),
    secretAccessKey: e('R2_SECRET_ACCESS_KEY'),
    bucket: e('R2_BUCKET_NAME'),
    endpoint: e('R2_ENDPOINT') || `https://${e('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
    publicBaseUrl: undefined, // always test the presigned path Meta will use
    uploadOriginal: false,
    keyPrefix: prefix,
  },
  createLogger({ level: 'warn' }),
);

let failures = 0;
const ok = (m: string) => console.log(`  ✓ ${m}`);
const bad = (m: string) => {
  failures++;
  console.log(`  ✗ ${m}`);
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-check-'));
const keys: string[] = [];

async function roundTrip(
  label: string,
  file: string,
  contentType: string,
  extra?: (url: string, size: number) => Promise<void>,
) {
  console.log(`\n${label}`);
  const key = `${prefix}/smoke/${randomUUID()}/${path.basename(file)}`;
  keys.push(key);
  const size = fs.statSync(file).size;
  await storage.upload(key, file, contentType);
  ok(`uploaded ${size} bytes (${contentType})`);
  const url = await storage.getUrl(key, 300);
  ok(`presigned GET (5 min): ${stripUrlQuery(url)}`);
  const res = await fetch(url); // no R2 credentials: only the signature in the URL
  const body = Buffer.from(await res.arrayBuffer());
  if (res.status === 200) ok('anonymous fetch → HTTP 200');
  else bad(`anonymous fetch → HTTP ${res.status}`);
  if (body.equals(fs.readFileSync(file))) ok('content matches byte-for-byte');
  else bad('content mismatch');
  const ct = res.headers.get('content-type');
  (ct === contentType ? ok : bad)(`Content-Type: ${ct}`);
  const cl = res.headers.get('content-length');
  (cl === String(size) ? ok : bad)(`Content-Length: ${cl}`);
  await extra?.(url, size);
  await storage.delete([key]);
  keys.splice(keys.indexOf(key), 1);
  const after = await fetch(url);
  await after.arrayBuffer();
  if (after.status === 404) ok('deleted; presigned URL now → HTTP 404');
  else bad(`after delete → HTTP ${after.status} (expected 404)`);
}

try {
  console.log(
    `Bucket "${e('R2_BUCKET_NAME')}", endpoint ${stripUrlQuery(e('R2_ENDPOINT') || `https://<account>.r2.cloudflarestorage.com`)}`,
  );
  const txt = path.join(dir, 'probe.txt');
  fs.writeFileSync(txt, `r2-check ${randomBytes(16).toString('hex')}\n`);
  await roundTrip('1. Text object', txt, 'text/plain');

  const ffmpeg = e('FFMPEG_PATH') || 'ffmpeg';
  const mp4 = path.join(dir, 'probe.mp4');
  execFileSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=540x960:rate=30',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '3',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    '-movflags',
    '+faststart',
    mp4,
  ]);
  await roundTrip(
    '2. MP4 object (what Meta fetches as video_url)',
    mp4,
    'video/mp4',
    async (url, size) => {
      const head = await fetch(url, { headers: { range: 'bytes=0-1023' } });
      await head.arrayBuffer();
      const ar = head.headers.get('accept-ranges');
      if (head.status === 206)
        ok(`Range request → HTTP 206 (${head.headers.get('content-range')})`);
      else bad(`Range request → HTTP ${head.status} (expected 206)`);
      console.log(
        `  ${ar === 'bytes' ? '✓' : '·'} Accept-Ranges: ${ar ?? '(not sent; range support proven by 206)'}`,
      );
      void size;
    },
  );
} catch (err) {
  bad(`${(err as Error).name}: ${(err as Error).message}`);
} finally {
  if (keys.length) await storage.delete(keys).catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} check(s) failed.` : '\nR2 integration OK.');
process.exit(failures ? 1 : 0);
