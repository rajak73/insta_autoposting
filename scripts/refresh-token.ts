/**
 * Refresh the long-lived Instagram user token (valid 60 days; must be ≥24h old).
 * The new token is stored AES-256-GCM encrypted in MongoDB (TOKEN_ENCRYPTION_KEY) and used
 * by the app from then on. Nothing sensitive is printed. Schedule it weekly, or set
 * TOKEN_AUTO_REFRESH=true to let the server do it.
 */
import mongoose from 'mongoose';
import { loadConfig, loadDotEnv } from '../src/config/index.js';
import { TokenProvider } from '../src/services/instagram/tokenProvider.js';
import { createLogger } from '../src/utils/logger.js';

loadDotEnv();
const config = loadConfig();
if (!config.security.tokenEncryptionKey) {
  console.error(
    "Set TOKEN_ENCRYPTION_KEY first (generate: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\").",
  );
  process.exit(1);
}
await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 15_000 });
try {
  const tp = new TokenProvider(
    config.instagram.accessToken,
    config.security.tokenEncryptionKey,
    createLogger({ level: 'info' }),
    { host: config.instagram.graphHost },
  );
  const { expiresAt } = await tp.refresh();
  console.log(
    `Token refreshed and stored encrypted. Expires: ${expiresAt?.toISOString() ?? 'unknown'}`,
  );
} catch (err) {
  console.error(`Refresh failed: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
