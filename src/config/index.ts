import fs from 'node:fs';
import path from 'node:path';

export * from './env.js';

/**
 * Load `.env` from the working directory if present. Variables already set in the
 * real environment (Docker, CI, shell) take precedence over the file.
 */
export function loadDotEnv(file = path.resolve('.env')): boolean {
  if (!fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}
