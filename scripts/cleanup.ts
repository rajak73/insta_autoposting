/**
 * One-shot cleanup of abandoned jobs, expired codes, orphaned temp dirs and R2 objects.
 * The server runs the same sweep every CLEANUP_INTERVAL_MINUTES; use this from cron
 * (e.g. `0 * * * * cd <checkout> && npm run cleanup`) or after an outage. The Docker image has
 * no tsx: there, run the compiled `node dist/scripts/cleanup.js` (README section 3).
 */
import mongoose from 'mongoose';
import { loadConfig, loadDotEnv } from '../src/config/index.js';
import { buildContainer } from '../src/container.js';

loadDotEnv();
const config = loadConfig();
const c = buildContainer(config);
await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 15_000 });
try {
  const report = await c.cleanup.runOnce();
  console.log('Cleanup report:', report);
} finally {
  await mongoose.disconnect();
}
