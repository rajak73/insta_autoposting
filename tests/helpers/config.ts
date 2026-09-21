import os from 'node:os';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../../src/config/env.js';

export const TEST_APP_SECRET = 'test-app-secret-0123456789abcdef';
export const TEST_VERIFY_TOKEN = 'verify-token-for-tests-123';
export const TEST_IG_USER_ID = '17841400000000001';
export const ALLOWED_SENDER = '1234567890123456';
export const OTHER_SENDER = '9999999999999999';

/** Minimal valid environment for tests; override per test. Never contains real credentials. */
export function testEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MONGODB_URI: 'mongodb://127.0.0.1:27017/test',
    WEBHOOK_VERIFY_TOKEN: TEST_VERIFY_TOKEN,
    META_APP_SECRET: TEST_APP_SECRET,
    INSTAGRAM_ACCESS_TOKEN: 'IGAAtest-token-not-real-000000000000',
    INSTAGRAM_USER_ID: TEST_IG_USER_ID,
    INSTAGRAM_API_VERSION: 'v24.0',
    ALLOWED_SENDER_IDS: ALLOWED_SENDER,
    ALLOWED_SOURCE_USERNAMES: 'allowed_creator,@Another.Creator',
    WATERMARK_TEXT: '@mybrand',
    R2_ACCOUNT_ID: 'testaccount',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    R2_BUCKET_NAME: 'test-bucket',
    TEMP_DIR: path.join(os.tmpdir(), 'reel-bot-tests'),
    DRY_RUN: 'true',
    FFMPEG_PATH: process.env.FFMPEG_PATH ?? 'ffmpeg',
    FFPROBE_PATH: process.env.FFPROBE_PATH ?? 'ffprobe',
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig(testEnv(overrides));
}
