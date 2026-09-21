import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError } from '../utils/errors.js';

export const DOWNLOADER_NAMES = ['instaloader', 'yt-dlp', 'direct'] as const;
export type DownloaderName = (typeof DOWNLOADER_NAMES)[number];

export const WATERMARK_POSITIONS = [
  'top-left',
  'top-center',
  'top-right',
  'center',
  'bottom-left',
  'bottom-center',
  'bottom-right',
] as const;
export type WatermarkPosition = (typeof WATERMARK_POSITIONS)[number];

export const FIT_MODES = ['pad', 'crop'] as const;
export type FitMode = (typeof FIT_MODES)[number];

export const DEFAULT_CAPTION_TEMPLATE =
  '{original_caption}\n\nSource: @{source_username}\n{watermark_text}';

const USERNAME_RE = /^[a-z0-9._]{1,30}$/;
const IG_SCOPED_ID_RE = /^\d{5,30}$/;

// ---------- small reusable schema pieces ----------

const bool = (def: boolean) => z.stringbool().default(def);

const int = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

const num = (def: number, min: number, max: number) =>
  z.coerce.number().min(min).max(max).default(def);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );

/** Binary paths like ".venv/bin/yt-dlp" are resolved now; bare names ("ffmpeg") stay PATH lookups. */
const binPath = (p: string) => (p.includes('/') ? path.resolve(p) : p);

/** Allow "\n" escape sequences in single-line .env values. */
const unescapeNewlines = (s: string) => s.replace(/\\n/g, '\n').replace(/\\t/g, '\t');

// ---------- raw environment schema ----------

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3000, 1, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: bool(false),
  TRUST_PROXY: z.string().default('loopback'),

  MONGODB_URI: z
    .string({ error: 'MONGODB_URI is required' })
    .trim()
    .regex(/^mongodb(\+srv)?:\/\//, 'MONGODB_URI must start with mongodb:// or mongodb+srv://'),

  WEBHOOK_VERIFY_TOKEN: z
    .string({ error: 'WEBHOOK_VERIFY_TOKEN is required' })
    .trim()
    .min(12, 'WEBHOOK_VERIFY_TOKEN must be at least 12 characters (use a long random string)'),
  META_APP_SECRET: z
    .string({ error: 'META_APP_SECRET is required (App settings > Basic > App secret)' })
    .trim()
    .min(16, 'META_APP_SECRET looks too short'),
  // Meta's docs say webhooks are signed with the Meta App Secret; several Instagram-Login
  // integrations report the Instagram app secret instead. Either is accepted when set.
  INSTAGRAM_APP_SECRET: optionalString,
  INSTAGRAM_ACCESS_TOKEN: z
    .string({ error: 'INSTAGRAM_ACCESS_TOKEN is required' })
    .trim()
    .min(20, 'INSTAGRAM_ACCESS_TOKEN looks too short'),
  INSTAGRAM_USER_ID: z
    .string({ error: 'INSTAGRAM_USER_ID is required' })
    .trim()
    .regex(IG_SCOPED_ID_RE, 'INSTAGRAM_USER_ID must be numeric (the professional account user_id)'),
  INSTAGRAM_API_VERSION: z
    .string({ error: 'INSTAGRAM_API_VERSION is required, e.g. v24.0' })
    .trim()
    .regex(/^v\d{2,3}\.\d$/, 'INSTAGRAM_API_VERSION must look like v24.0'),
  INSTAGRAM_GRAPH_HOST: z.url({ protocol: /^https$/ }).default('https://graph.instagram.com'),

  ALLOWED_SENDER_IDS: csv,
  ALLOWED_SOURCE_USERNAMES: csv,

  WATERMARK_TEXT: z.string().default(''),
  WATERMARK_LOGO_PATH: optionalString,
  WATERMARK_FONT_PATH: optionalString,
  WATERMARK_POSITION: z.enum(WATERMARK_POSITIONS).default('bottom-left'),
  WATERMARK_FONT_SIZE: int(44, 12, 160),
  WATERMARK_OPACITY: num(0.85, 0.1, 1),
  WATERMARK_LOGO_WIDTH_RATIO: num(0.16, 0.04, 0.4),

  VIDEO_BRIGHTNESS: num(0.02, -0.1, 0.1),
  VIDEO_SATURATION: num(1.05, 0.8, 1.2),
  VIDEO_CONTRAST: num(1.0, 0.9, 1.1),
  VIDEO_FIT_MODE: z.enum(FIT_MODES).default('pad'),
  VIDEO_PAD_COLOR: z
    .string()
    .regex(/^(black|white|0x[0-9a-fA-F]{6})$/, 'VIDEO_PAD_COLOR must be black, white or 0xRRGGBB')
    .default('black'),
  VIDEO_OUTPUT_WIDTH: int(1080, 320, 1080),
  VIDEO_OUTPUT_HEIGHT: int(1920, 568, 1920),
  VIDEO_CRF: int(20, 14, 32),
  VIDEO_PRESET: z
    .enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'])
    .default('medium'),
  VIDEO_AUDIO_BITRATE_KBPS: int(128, 64, 256),
  VIDEO_ADD_SILENT_AUDIO: bool(true),
  VIDEO_MAX_DURATION_SECONDS: int(180, 3, 900),
  VIDEO_MIN_DURATION_SECONDS: int(3, 1, 60),
  MAX_INPUT_FILE_MB: int(200, 1, 1000),
  MAX_OUTPUT_FILE_MB: int(250, 1, 300),
  PROCESSING_TIMEOUT_SECONDS: int(900, 30, 7200),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),

  DOWNLOADER_ORDER: z.string().default('instaloader,yt-dlp,direct'),
  DOWNLOAD_TIMEOUT_SECONDS: int(120, 10, 1800),
  PYTHON_PATH: z.string().default('python3'),
  INSTALOADER_HELPER_PATH: z.string().default('scripts/instaloader_helper.py'),
  YTDLP_PATH: z.string().default('yt-dlp'),
  EXTRA_ALLOWED_MEDIA_HOSTS: csv,

  DEFAULT_CAPTION_TEMPLATE: z.string().default(DEFAULT_CAPTION_TEMPLATE),

  R2_ACCOUNT_ID: optionalString,
  R2_ACCESS_KEY_ID: optionalString,
  R2_SECRET_ACCESS_KEY: optionalString,
  R2_BUCKET_NAME: optionalString,
  R2_PUBLIC_BASE_URL: optionalString,
  R2_ENDPOINT: optionalString,
  R2_UPLOAD_ORIGINAL: bool(false),
  R2_KEY_PREFIX: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/, 'R2_KEY_PREFIX: lowercase letters, digits and dashes only')
    .default('reel-bot'),

  PREVIEW_EXPIRY_MINUTES: int(60, 5, 10080),
  CONFIRMATION_CODE_EXPIRY_MINUTES: z.coerce.number().int().min(5).max(10080).optional(),
  CONFIRMATION_CODE_LENGTH: int(4, 4, 8),
  PUBLISH_URL_EXPIRY_MINUTES: int(120, 15, 1440),

  DRY_RUN: bool(true),
  DRY_RUN_VALIDATE_CONTAINER: bool(false),
  DM_DRY_RUN: bool(false),
  SEND_PREVIEW_VIDEO_ATTACHMENT: bool(false),
  SHARE_TO_FEED: bool(true),
  PUBLISH_POLL_INITIAL_SECONDS: int(10, 1, 120),
  PUBLISH_POLL_MAX_SECONDS: int(60, 5, 600),
  PUBLISH_TIMEOUT_SECONDS: int(600, 60, 3600),

  ALLOW_MANUAL_SOURCE_CONFIRMATION: bool(false),
  JOB_CONCURRENCY: int(1, 1, 4),
  TEMP_DIR: z.string().default('temp'),
  CLEANUP_INTERVAL_MINUTES: int(10, 1, 1440),
  ABANDONED_JOB_HOURS: int(24, 1, 720),
  SHUTDOWN_TIMEOUT_SECONDS: int(30, 1, 600),

  ADMIN_API_TOKEN: optionalString,
  TOKEN_ENCRYPTION_KEY: optionalString,
  TOKEN_AUTO_REFRESH: bool(false),
});

type RawEnv = z.infer<typeof EnvSchema>;

// ---------- typed application config ----------

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint: string;
  publicBaseUrl: string | undefined;
  uploadOriginal: boolean;
  keyPrefix: string;
}

export interface AppConfig {
  env: RawEnv['NODE_ENV'];
  port: number;
  logLevel: RawEnv['LOG_LEVEL'];
  logPretty: boolean;
  trustProxy: boolean | number | string;
  mongodbUri: string;
  instagram: {
    verifyToken: string;
    /** Every secret accepted for X-Hub-Signature-256 (Meta app secret first). */
    appSecrets: string[];
    accessToken: string;
    userId: string;
    apiVersion: string;
    graphHost: string;
    allowedSenderIds: ReadonlySet<string>;
    allowedSourceUsernames: ReadonlySet<string>;
  };
  watermark: {
    text: string;
    logoPath: string | undefined;
    fontPath: string | undefined;
    position: WatermarkPosition;
    fontSize: number;
    opacity: number;
    logoWidthRatio: number;
  };
  video: {
    brightness: number;
    saturation: number;
    contrast: number;
    fitMode: FitMode;
    padColor: string;
    width: number;
    height: number;
    crf: number;
    preset: string;
    audioBitrateKbps: number;
    addSilentAudio: boolean;
    maxDurationSec: number;
    minDurationSec: number;
    maxInputBytes: number;
    maxOutputBytes: number;
    processingTimeoutMs: number;
    ffmpegPath: string;
    ffprobePath: string;
  };
  downloads: {
    order: DownloaderName[];
    timeoutMs: number;
    maxBytes: number;
    pythonPath: string;
    instaloaderHelperPath: string;
    ytDlpPath: string;
    extraAllowedHosts: string[];
  };
  caption: { template: string };
  r2: R2Config | null;
  publishing: {
    dryRun: boolean;
    dryRunValidateContainer: boolean;
    shareToFeed: boolean;
    pollInitialMs: number;
    pollMaxMs: number;
    timeoutMs: number;
    publishUrlExpirySec: number;
  };
  messaging: { dmDryRun: boolean; sendPreviewAttachment: boolean };
  jobs: {
    codeLength: number;
    codeExpiryMinutes: number;
    previewExpiryMinutes: number;
    allowManualSourceConfirmation: boolean;
    concurrency: number;
    tempDir: string;
    cleanupIntervalMs: number;
    abandonedJobHours: number;
    shutdownTimeoutMs: number;
  };
  admin: { apiToken: string | undefined };
  security: { tokenEncryptionKey: Buffer | undefined; tokenAutoRefresh: boolean };
}

function parseTrustProxy(v: string): boolean | number | string {
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

function parseEncryptionKey(v: string | undefined, issues: string[]): Buffer | undefined {
  if (!v) return undefined;
  let key: Buffer | undefined;
  if (/^[0-9a-fA-F]{64}$/.test(v)) key = Buffer.from(v, 'hex');
  else if (/^[A-Za-z0-9+/]{43}=?$/.test(v)) key = Buffer.from(v, 'base64');
  if (!key || key.length !== 32) {
    issues.push('TOKEN_ENCRYPTION_KEY must be 32 bytes as 64 hex chars or base64');
    return undefined;
  }
  return key;
}

/**
 * Parse and validate configuration. Throws ConfigError listing every problem.
 * Error messages name variables but never echo their (possibly secret) values.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => {
        const key = i.path.join('.') || '(root)';
        return i.message.includes(key) ? i.message : `${key}: ${i.message}`;
      }),
    );
  }
  const e = parsed.data;
  const issues: string[] = [];

  // Allowlists ------------------------------------------------------------
  const senderIds = new Set(e.ALLOWED_SENDER_IDS);
  // An empty sender allowlist is allowed: every DM is rejected (and its IGSID logged), which is
  // how the operator discovers their own IGSID during setup.
  for (const id of senderIds) {
    if (!IG_SCOPED_ID_RE.test(id)) issues.push(`ALLOWED_SENDER_IDS entry "${id}" is not numeric`);
  }
  const sourceUsernames = new Set(
    e.ALLOWED_SOURCE_USERNAMES.map((u) => u.replace(/^@/, '').toLowerCase()),
  );
  if (sourceUsernames.size === 0) {
    issues.push('ALLOWED_SOURCE_USERNAMES must contain at least one username');
  }
  for (const u of sourceUsernames) {
    if (!USERNAME_RE.test(u)) issues.push(`ALLOWED_SOURCE_USERNAMES entry "${u}" is invalid`);
  }

  // Downloaders ------------------------------------------------------------
  const order = e.DOWNLOADER_ORDER.split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const badDownloaders = order.filter((x) => !(DOWNLOADER_NAMES as readonly string[]).includes(x));
  if (badDownloaders.length > 0) {
    issues.push(
      `DOWNLOADER_ORDER contains unknown adapters: ${badDownloaders.join(', ')} (valid: ${DOWNLOADER_NAMES.join(', ')})`,
    );
  }
  if (order.length === 0) issues.push('DOWNLOADER_ORDER must list at least one adapter');

  const extraHosts = e.EXTRA_ALLOWED_MEDIA_HOSTS.map((h) => h.toLowerCase().replace(/^\./, ''));
  for (const h of extraHosts) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) {
      issues.push(`EXTRA_ALLOWED_MEDIA_HOSTS entry "${h}" is not a hostname`);
    }
  }

  // Watermark ----------------------------------------------------------------
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const watermarkText = e.WATERMARK_TEXT.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (watermarkText.length > 60) issues.push('WATERMARK_TEXT must be at most 60 characters');
  if (e.WATERMARK_LOGO_PATH) {
    if (!e.WATERMARK_LOGO_PATH.toLowerCase().endsWith('.png')) {
      issues.push('WATERMARK_LOGO_PATH must point to a transparent .png file');
    } else if (e.NODE_ENV !== 'test' && !fs.existsSync(e.WATERMARK_LOGO_PATH)) {
      issues.push('WATERMARK_LOGO_PATH does not exist');
    }
  }
  if (e.WATERMARK_FONT_PATH && e.NODE_ENV !== 'test' && !fs.existsSync(e.WATERMARK_FONT_PATH)) {
    issues.push('WATERMARK_FONT_PATH does not exist');
  }

  if (e.VIDEO_MIN_DURATION_SECONDS >= e.VIDEO_MAX_DURATION_SECONDS) {
    issues.push('VIDEO_MIN_DURATION_SECONDS must be lower than VIDEO_MAX_DURATION_SECONDS');
  }
  if (e.PUBLISH_POLL_INITIAL_SECONDS > e.PUBLISH_POLL_MAX_SECONDS) {
    issues.push('PUBLISH_POLL_INITIAL_SECONDS must not exceed PUBLISH_POLL_MAX_SECONDS');
  }

  // R2 -----------------------------------------------------------------------
  const r2Fields = [e.R2_ACCOUNT_ID, e.R2_ACCESS_KEY_ID, e.R2_SECRET_ACCESS_KEY, e.R2_BUCKET_NAME];
  let r2: R2Config | null = null;
  if (r2Fields.some(Boolean)) {
    if (!r2Fields.every(Boolean)) {
      issues.push(
        'R2 is partially configured: set all of R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME',
      );
    } else {
      const endpoint = e.R2_ENDPOINT ?? `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
      if (!/^https:\/\//.test(endpoint)) issues.push('R2_ENDPOINT must be an https URL');
      if (e.R2_PUBLIC_BASE_URL && !/^https:\/\//.test(e.R2_PUBLIC_BASE_URL)) {
        issues.push('R2_PUBLIC_BASE_URL must be an https URL (Meta must fetch it over HTTPS)');
      }
      r2 = {
        accountId: e.R2_ACCOUNT_ID!,
        accessKeyId: e.R2_ACCESS_KEY_ID!,
        secretAccessKey: e.R2_SECRET_ACCESS_KEY!,
        bucket: e.R2_BUCKET_NAME!,
        endpoint,
        publicBaseUrl: e.R2_PUBLIC_BASE_URL?.replace(/\/+$/, ''),
        uploadOriginal: e.R2_UPLOAD_ORIGINAL,
        keyPrefix: e.R2_KEY_PREFIX,
      };
    }
  } else if (e.NODE_ENV === 'production') {
    issues.push('R2 must be configured in production (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, ...)');
  }

  // Security -----------------------------------------------------------------
  if (e.INSTAGRAM_APP_SECRET && e.INSTAGRAM_APP_SECRET.length < 16) {
    issues.push('INSTAGRAM_APP_SECRET looks too short');
  }
  if (e.ADMIN_API_TOKEN && e.ADMIN_API_TOKEN.length < 24) {
    issues.push('ADMIN_API_TOKEN must be at least 24 characters when set');
  }
  const encryptionKey = parseEncryptionKey(e.TOKEN_ENCRYPTION_KEY, issues);
  if (e.TOKEN_AUTO_REFRESH && !encryptionKey) {
    issues.push('TOKEN_AUTO_REFRESH=true requires TOKEN_ENCRYPTION_KEY');
  }
  if (!e.DRY_RUN && e.DM_DRY_RUN) {
    issues.push('DM_DRY_RUN=true is only allowed together with DRY_RUN=true');
  }

  if (issues.length > 0) throw new ConfigError(issues);

  return {
    env: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    logPretty: e.LOG_PRETTY,
    trustProxy: parseTrustProxy(e.TRUST_PROXY),
    mongodbUri: e.MONGODB_URI,
    instagram: {
      verifyToken: e.WEBHOOK_VERIFY_TOKEN,
      appSecrets: [e.META_APP_SECRET, e.INSTAGRAM_APP_SECRET].filter(
        (x, i, all): x is string => Boolean(x) && all.indexOf(x) === i,
      ),
      accessToken: e.INSTAGRAM_ACCESS_TOKEN,
      userId: e.INSTAGRAM_USER_ID,
      apiVersion: e.INSTAGRAM_API_VERSION,
      graphHost: e.INSTAGRAM_GRAPH_HOST.replace(/\/+$/, ''),
      allowedSenderIds: senderIds,
      allowedSourceUsernames: sourceUsernames,
    },
    watermark: {
      text: watermarkText,
      logoPath: e.WATERMARK_LOGO_PATH ? path.resolve(e.WATERMARK_LOGO_PATH) : undefined,
      fontPath: e.WATERMARK_FONT_PATH ? path.resolve(e.WATERMARK_FONT_PATH) : undefined,
      position: e.WATERMARK_POSITION,
      fontSize: e.WATERMARK_FONT_SIZE,
      opacity: e.WATERMARK_OPACITY,
      logoWidthRatio: e.WATERMARK_LOGO_WIDTH_RATIO,
    },
    video: {
      brightness: e.VIDEO_BRIGHTNESS,
      saturation: e.VIDEO_SATURATION,
      contrast: e.VIDEO_CONTRAST,
      fitMode: e.VIDEO_FIT_MODE,
      padColor: e.VIDEO_PAD_COLOR,
      width: e.VIDEO_OUTPUT_WIDTH - (e.VIDEO_OUTPUT_WIDTH % 2),
      height: e.VIDEO_OUTPUT_HEIGHT - (e.VIDEO_OUTPUT_HEIGHT % 2),
      crf: e.VIDEO_CRF,
      preset: e.VIDEO_PRESET,
      audioBitrateKbps: e.VIDEO_AUDIO_BITRATE_KBPS,
      addSilentAudio: e.VIDEO_ADD_SILENT_AUDIO,
      maxDurationSec: e.VIDEO_MAX_DURATION_SECONDS,
      minDurationSec: e.VIDEO_MIN_DURATION_SECONDS,
      maxInputBytes: e.MAX_INPUT_FILE_MB * 1024 * 1024,
      maxOutputBytes: e.MAX_OUTPUT_FILE_MB * 1024 * 1024,
      processingTimeoutMs: e.PROCESSING_TIMEOUT_SECONDS * 1000,
      ffmpegPath: binPath(e.FFMPEG_PATH),
      ffprobePath: binPath(e.FFPROBE_PATH),
    },
    downloads: {
      order: [...new Set(order)] as DownloaderName[],
      timeoutMs: e.DOWNLOAD_TIMEOUT_SECONDS * 1000,
      maxBytes: e.MAX_INPUT_FILE_MB * 1024 * 1024,
      pythonPath: binPath(e.PYTHON_PATH),
      instaloaderHelperPath: path.resolve(e.INSTALOADER_HELPER_PATH),
      ytDlpPath: binPath(e.YTDLP_PATH),
      extraAllowedHosts: extraHosts,
    },
    caption: { template: unescapeNewlines(e.DEFAULT_CAPTION_TEMPLATE) },
    r2,
    publishing: {
      dryRun: e.DRY_RUN,
      dryRunValidateContainer: e.DRY_RUN_VALIDATE_CONTAINER,
      shareToFeed: e.SHARE_TO_FEED,
      pollInitialMs: e.PUBLISH_POLL_INITIAL_SECONDS * 1000,
      pollMaxMs: e.PUBLISH_POLL_MAX_SECONDS * 1000,
      timeoutMs: e.PUBLISH_TIMEOUT_SECONDS * 1000,
      publishUrlExpirySec: e.PUBLISH_URL_EXPIRY_MINUTES * 60,
    },
    messaging: {
      dmDryRun: e.DM_DRY_RUN,
      sendPreviewAttachment: e.SEND_PREVIEW_VIDEO_ATTACHMENT,
    },
    jobs: {
      codeLength: e.CONFIRMATION_CODE_LENGTH,
      codeExpiryMinutes: e.CONFIRMATION_CODE_EXPIRY_MINUTES ?? e.PREVIEW_EXPIRY_MINUTES,
      previewExpiryMinutes: e.PREVIEW_EXPIRY_MINUTES,
      allowManualSourceConfirmation: e.ALLOW_MANUAL_SOURCE_CONFIRMATION,
      concurrency: e.JOB_CONCURRENCY,
      tempDir: path.resolve(e.TEMP_DIR),
      cleanupIntervalMs: e.CLEANUP_INTERVAL_MINUTES * 60_000,
      abandonedJobHours: e.ABANDONED_JOB_HOURS,
      shutdownTimeoutMs: e.SHUTDOWN_TIMEOUT_SECONDS * 1000,
    },
    admin: { apiToken: e.ADMIN_API_TOKEN },
    security: { tokenEncryptionKey: encryptionKey, tokenAutoRefresh: e.TOKEN_AUTO_REFRESH },
  };
}
