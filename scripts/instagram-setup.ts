/**
 * Instagram setup helper (official Instagram API with Instagram Login).
 *
 *   npm run ig:setup -- whoami         # prints user_id (→ INSTAGRAM_USER_ID) and username
 *   npm run ig:setup -- subscribe      # POST /<IG_ID>/subscribed_apps?subscribed_fields=messages
 *   npm run ig:setup -- subscriptions  # GET  /<IG_ID>/subscribed_apps
 *   npm run ig:setup -- limit          # GET  /<IG_ID>/content_publishing_limit
 *
 * Needs only INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_API_VERSION (plus INSTAGRAM_USER_ID for
 * everything except whoami), so it works before the rest of .env is filled in.
 */
import { loadDotEnv } from '../src/config/index.js';
import { GraphClient } from '../src/services/instagram/graphClient.js';
import { createLogger } from '../src/utils/logger.js';
import { maskSecret } from '../src/utils/redact.js';

loadDotEnv();
const token = process.env.INSTAGRAM_ACCESS_TOKEN?.trim();
const version = process.env.INSTAGRAM_API_VERSION?.trim();
const host = process.env.INSTAGRAM_GRAPH_HOST?.trim() || 'https://graph.instagram.com';
if (!token || !version) {
  console.error('Set INSTAGRAM_ACCESS_TOKEN and INSTAGRAM_API_VERSION (e.g. v26.0) in .env first.');
  process.exit(1);
}
const graph = new GraphClient({
  host,
  version,
  token: () => Promise.resolve(token),
  logger: createLogger({ level: 'error' }),
});
const cmd = process.argv[2] ?? 'whoami';

function igUserId(): string {
  const id = process.env.INSTAGRAM_USER_ID?.trim();
  if (!id) {
    console.error('Set INSTAGRAM_USER_ID first (run: npm run ig:setup -- whoami).');
    process.exit(1);
  }
  return id;
}

try {
  switch (cmd) {
    case 'whoami': {
      const me = await graph.request<Record<string, unknown>>('GET', 'me', {
        query: { fields: 'user_id,username,account_type,name' },
      });
      console.log(`Token: ${maskSecret(token)}`);
      console.log(me);
      console.log(
        `\n→ Set INSTAGRAM_USER_ID=${String(me.user_id)} (user_id, not the app-scoped "id").`,
      );
      // Documented values: "Business" or "Media_Creator" (compare case-insensitively).
      const type = typeof me.account_type === 'string' ? me.account_type.toUpperCase() : '';
      if (type && type !== 'BUSINESS' && type !== 'MEDIA_CREATOR') {
        console.log(
          '⚠ Publishing and messaging require a professional (Creator or Business) account.',
        );
      }
      break;
    }
    case 'subscribe': {
      const res = await graph.request('POST', `${igUserId()}/subscribed_apps`, {
        query: { subscribed_fields: 'messages' },
      });
      console.log('Subscribed to "messages" webhooks:', res);
      break;
    }
    case 'subscriptions':
      console.log(await graph.request('GET', `${igUserId()}/subscribed_apps`));
      break;
    case 'limit':
      console.log(
        await graph.request('GET', `${igUserId()}/content_publishing_limit`, {
          query: { fields: 'quota_usage,config' },
        }),
      );
      break;
    default:
      console.error(`Unknown command "${cmd}". Use whoami | subscribe | subscriptions | limit.`);
      process.exit(1);
  }
} catch (err) {
  console.error(`Failed: ${(err as Error).message}`);
  process.exit(1);
}
