/**
 * Setup doctor: validates .env and checks every dependency the bot needs.
 *   npm run env:check            # local checks + MongoDB + R2 + Instagram token
 *   npm run env:check -- --offline   # skip network checks
 */
import mongoose from 'mongoose';
import { loadConfig, loadDotEnv } from '../src/config/index.js';
import { buildContainer } from '../src/container.js';
import { ConfigError } from '../src/utils/errors.js';
import { maskSecret } from '../src/utils/redact.js';
import { runProcess, safeChildEnv } from '../src/utils/subprocess.js';

const offline = process.argv.includes('--offline');
let failures = 0;
const ok = (msg: string) => console.log(`  ✓ ${msg}`);
const bad = (msg: string) => {
  failures++;
  console.log(`  ✗ ${msg}`);
};
const warn = (msg: string) => console.log(`  ! ${msg}`);

loadDotEnv();
console.log('Configuration');
let config;
try {
  config = loadConfig();
  ok(
    `environment valid (NODE_ENV=${config.env}, DRY_RUN=${config.publishing.dryRun}, DM_DRY_RUN=${config.messaging.dmDryRun})`,
  );
  ok(
    `token ${maskSecret(config.instagram.accessToken)}, API ${config.instagram.apiVersion}, IG user ${config.instagram.userId}`,
  );
  ok(
    `allowlists: ${config.instagram.allowedSenderIds.size} sender(s), sources: ${[...config.instagram.allowedSourceUsernames].join(', ')}`,
  );
} catch (err) {
  if (err instanceof ConfigError) {
    for (const i of err.issues) bad(i);
    process.exit(1);
  }
  throw err;
}
const c = buildContainer(config, {});

console.log('\nTools');
const caps = await c.ffmpeg.checkCapabilities();
if (caps.ok)
  ok(`ffmpeg OK (${config.video.ffmpegPath})${config.watermark.text ? ' with drawtext' : ''}`);
else caps.problems.forEach(bad);
for (const [name, cmd, args] of [
  ['ffprobe', config.video.ffprobePath, ['-version']],
  [
    'instaloader (python helper)',
    config.downloads.pythonPath,
    ['-c', 'import instaloader; print(instaloader.__version__)'],
  ],
  ['yt-dlp', config.downloads.ytDlpPath, ['--version']],
] as const) {
  const needed =
    name === 'ffprobe' ||
    (name.startsWith('instaloader') && config.downloads.order.includes('instaloader')) ||
    (name === 'yt-dlp' && config.downloads.order.includes('yt-dlp'));
  try {
    const r = await runProcess(cmd, [...args], { timeoutMs: 20_000, env: safeChildEnv() });
    if (r.exitCode === 0) ok(`${name} ${r.stdout.split('\n')[0]!.trim().slice(0, 60)}`);
    else (needed ? bad : warn)(`${name} failed: ${r.stderr.trim().slice(0, 120)}`);
  } catch {
    (needed ? bad : warn)(`${name} not found at "${cmd}"`);
  }
}

if (!offline) {
  console.log('\nServices');
  try {
    await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 10_000 });
    ok('MongoDB reachable');
    await mongoose.disconnect();
  } catch (err) {
    bad(`MongoDB: ${(err as Error).message}`);
  }
  if (c.storage.configured) {
    try {
      await c.storage.ping();
      ok(`R2 bucket "${config.r2!.bucket}" reachable`);
    } catch (err) {
      bad(`R2: ${(err as Error).name} ${(err as Error).message}`);
    }
  } else {
    (config.env === 'production' ? bad : warn)('R2 not configured');
  }
  try {
    const me = await c.graph.request<{ user_id?: string; username?: string }>('GET', 'me', {
      query: { fields: 'user_id,username' },
    });
    if (String(me.user_id) === config.instagram.userId)
      ok(`Instagram token valid for @${me.username} (${me.user_id})`);
    else
      bad(
        `INSTAGRAM_USER_ID=${config.instagram.userId} but the token belongs to user_id ${me.user_id} (@${me.username})`,
      );
  } catch (err) {
    bad(`Instagram token: ${(err as Error).message}`);
  }
}

console.log(failures ? `\n${failures} problem(s) found.` : '\nAll checks passed.');
process.exit(failures ? 1 : 0);
