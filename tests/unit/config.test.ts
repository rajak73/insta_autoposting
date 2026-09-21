import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { ConfigError } from '../../src/utils/errors.js';
import { testEnv } from '../helpers/config.js';

describe('loadConfig', () => {
  it('parses a valid environment with safe defaults', () => {
    const cfg = loadConfig(testEnv());
    expect(cfg.publishing.dryRun).toBe(true);
    expect(cfg.instagram.allowedSenderIds.has('1234567890123456')).toBe(true);
    // usernames are normalised: lower-case, leading @ stripped
    expect([...cfg.instagram.allowedSourceUsernames]).toEqual([
      'allowed_creator',
      'another.creator',
    ]);
    expect(cfg.downloads.order).toEqual(['instaloader', 'yt-dlp', 'direct']);
    expect(cfg.video.width).toBe(1080);
    expect(cfg.video.height).toBe(1920);
    expect(cfg.r2?.endpoint).toBe('https://testaccount.r2.cloudflarestorage.com');
    expect(cfg.jobs.codeExpiryMinutes).toBe(60);
    expect(cfg.caption.template).toContain('{original_caption}');
  });

  it('DRY_RUN defaults to true when unset', () => {
    const cfg = loadConfig(testEnv({ DRY_RUN: undefined }));
    expect(cfg.publishing.dryRun).toBe(true);
  });

  it('treats allowlists as comma-separated and trims entries', () => {
    const cfg = loadConfig(
      testEnv({ ALLOWED_SENDER_IDS: ' 111111 , 222222,,', ALLOWED_SOURCE_USERNAMES: 'a, b ,@C' }),
    );
    expect([...cfg.instagram.allowedSenderIds]).toEqual(['111111', '222222']);
    expect([...cfg.instagram.allowedSourceUsernames]).toEqual(['a', 'b', 'c']);
  });

  it('reports every problem at once and never echoes secret values', () => {
    const secret = 'short';
    let err: unknown;
    try {
      loadConfig(
        testEnv({
          META_APP_SECRET: secret,
          ALLOWED_SENDER_IDS: '',
          ALLOWED_SOURCE_USERNAMES: '',
          INSTAGRAM_API_VERSION: '24',
        }),
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const issues = (err as ConfigError).issues.join('\n');
    expect(issues).toMatch(/META_APP_SECRET/);
    expect(issues).toMatch(/INSTAGRAM_API_VERSION/);
    expect(issues).not.toContain(`"${secret}"`);
  });

  it('allows an empty sender allowlist (rejects every sender; used to discover the IGSID)', () => {
    const cfg = loadConfig(testEnv({ ALLOWED_SENDER_IDS: '' }));
    expect(cfg.instagram.allowedSenderIds.size).toBe(0);
  });

  it('rejects an empty source allowlist and non-numeric sender ids', () => {
    expect(() => loadConfig(testEnv({ ALLOWED_SENDER_IDS: 'me' }))).toThrow(/ALLOWED_SENDER_IDS/);
    expect(() => loadConfig(testEnv({ ALLOWED_SOURCE_USERNAMES: ' , ' }))).toThrow(
      /ALLOWED_SOURCE_USERNAMES/,
    );
  });

  it('keeps colour adjustments within a subtle range', () => {
    expect(() => loadConfig(testEnv({ VIDEO_BRIGHTNESS: '0.5' }))).toThrow(/VIDEO_BRIGHTNESS/);
    expect(() => loadConfig(testEnv({ VIDEO_SATURATION: '2' }))).toThrow(/VIDEO_SATURATION/);
  });

  it('rejects unknown downloader names and partial R2 config', () => {
    expect(() => loadConfig(testEnv({ DOWNLOADER_ORDER: 'instaloader,cookies-grabber' }))).toThrow(
      /unknown adapters/,
    );
    expect(() => loadConfig(testEnv({ R2_SECRET_ACCESS_KEY: undefined }))).toThrow(/partially/);
  });

  it('requires R2 in production and forbids DM_DRY_RUN with real publishing', () => {
    expect(() =>
      loadConfig(
        testEnv({
          NODE_ENV: 'production',
          R2_ACCOUNT_ID: undefined,
          R2_ACCESS_KEY_ID: undefined,
          R2_SECRET_ACCESS_KEY: undefined,
          R2_BUCKET_NAME: undefined,
        }),
      ),
    ).toThrow(/R2 must be configured/);
    expect(() => loadConfig(testEnv({ DRY_RUN: 'false', DM_DRY_RUN: 'true' }))).toThrow(
      /DM_DRY_RUN/,
    );
  });

  it('resolves relative binary paths to absolute (subprocess cwd must not matter)', () => {
    const cfg = loadConfig(testEnv({ YTDLP_PATH: '.venv/bin/yt-dlp', PYTHON_PATH: 'python3' }));
    expect(cfg.downloads.ytDlpPath).toBe(path.resolve('.venv/bin/yt-dlp'));
    expect(cfg.downloads.pythonPath).toBe('python3'); // bare names stay PATH lookups
  });

  it('unescapes \\n in the caption template', () => {
    const cfg = loadConfig(testEnv({ DEFAULT_CAPTION_TEMPLATE: 'a\\n\\nb' }));
    expect(cfg.caption.template).toBe('a\n\nb');
  });

  it('validates the token encryption key length', () => {
    expect(() => loadConfig(testEnv({ TOKEN_ENCRYPTION_KEY: 'abc' }))).toThrow(
      /TOKEN_ENCRYPTION_KEY/,
    );
    const cfg = loadConfig(testEnv({ TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) }));
    expect(cfg.security.tokenEncryptionKey?.length).toBe(32);
  });
});
