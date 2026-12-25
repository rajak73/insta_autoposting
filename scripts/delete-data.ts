/**
 * Handles a data-deletion request (see /data-deletion): deletes every job that names one
 * person, with its R2 objects and temp files.
 *   npm run data:delete -- --sender <instagram-scoped id>
 *   npm run data:delete -- --username <reel owner>
 * A job that is publishing right now, or whose files could not be deleted, is kept and
 * counted; run the command again later.
 */
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { loadConfig, loadDotEnv } from '../src/config/index.js';
import { buildContainer } from '../src/container.js';
import { normalizeUsername } from '../src/services/jobs/sourceVerifier.js';

const { values } = parseArgs({
  options: { sender: { type: 'string' }, username: { type: 'string' } },
});
if (!values.sender === !values.username) {
  console.error('Usage: npm run data:delete -- --sender <id> | --username <instagram username>');
  process.exit(1);
}

loadDotEnv();
const config = loadConfig();
const c = buildContainer(config);
await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 15_000 });
try {
  const report = await c.jobs.forget(
    values.sender
      ? { senderId: values.sender }
      : { sourceOwnerUsername: normalizeUsername(values.username!) },
  );
  console.log('Data deletion report:', report);
} finally {
  await mongoose.disconnect();
}
