import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../../utils/logger.js';
import { AppError } from '../../utils/errors.js';
import { parseInstagramPermalink } from '../../utils/instagramUrls.js';
import { runProcess, safeChildEnv, summarizeStderr } from '../../utils/subprocess.js';
import type { DownloadInput, DownloadResult, ReelDownloader, ReelMetadata } from './types.js';
import type { ProcessRunner } from './instaloaderDownloader.js';

const USERNAME_RE = /^[a-z0-9._]{1,30}$/;
const OUTPUT_STEM = 'source-ytdlp';

/**
 * Flags applied to every yt-dlp invocation. They guarantee no config file, cookie jar or
 * browser profile is ever read, so only anonymous (public) access is possible.
 */
export const YTDLP_SAFETY_FLAGS = [
  '--ignore-config',
  '--no-cookies',
  '--no-cookies-from-browser',
  '--no-cache-dir',
  '--no-playlist',
  '--no-warnings',
  '--no-progress',
  '--retries',
  '1',
  '--socket-timeout',
  '20',
] as const;

interface YtDlpInfo {
  id?: string;
  channel?: string;
  uploader_id?: string;
  description?: string;
  duration?: number;
  vcodec?: string;
}

function mapYtDlpError(stderr: string): AppError {
  const s = stderr.toLowerCase();
  const summary = summarizeStderr(stderr);
  if (s.includes('login required') || s.includes('log in') || s.includes('rate-limit')) {
    return new AppError('YTDLP_LOGIN_REQUIRED', summary);
  }
  if (s.includes('file is larger than max-filesize') || s.includes('max-filesize')) {
    return new AppError('FILE_TOO_LARGE', summary);
  }
  if (s.includes('not available') || s.includes('404'))
    return new AppError('YTDLP_NOT_FOUND', summary);
  return new AppError('YTDLP_ERROR', summary);
}

export class YtDlpDownloader implements ReelDownloader {
  readonly name = 'yt-dlp' as const;

  constructor(
    private readonly opts: {
      ytDlpPath: string;
      ffmpegPath: string;
      timeoutMs: number;
      logger: Logger;
      run?: ProcessRunner;
    },
  ) {}

  canHandle(url: string): Promise<boolean> {
    return Promise.resolve(parseInstagramPermalink(url) !== null);
  }

  /** Canonical URL we construct ourselves from a validated shortcode (never user text). */
  private canonical(url: string): string {
    const link = parseInstagramPermalink(url);
    if (!link) throw new AppError('UNSUPPORTED_URL', 'Not an Instagram post/reel URL');
    return link.canonicalUrl;
  }

  private ffmpegLocationArgs(): string[] {
    // Only pass an explicit location when FFMPEG_PATH is a path (otherwise yt-dlp uses PATH).
    return this.opts.ffmpegPath.includes('/') ? ['--ffmpeg-location', this.opts.ffmpegPath] : [];
  }

  /** Arguments for a metadata-only lookup (exported for tests). */
  metadataArgs(url: string): string[] {
    return [
      ...YTDLP_SAFETY_FLAGS,
      '--dump-single-json',
      '--skip-download',
      '--',
      this.canonical(url),
    ];
  }

  /** Arguments for a download into `destDir` (exported for tests). */
  downloadArgs(url: string, destDir: string, maxBytes: number): string[] {
    return [
      ...YTDLP_SAFETY_FLAGS,
      ...this.ffmpegLocationArgs(),
      '--no-part',
      '--no-mtime',
      // A carousel post expands to several videos; only ever take one file.
      '--playlist-items',
      '1',
      '--restrict-filenames',
      '--max-filesize',
      String(maxBytes),
      '-f',
      'b[ext=mp4]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b',
      '--merge-output-format',
      'mp4',
      // Print the info JSON (owner, caption) *and* download: used for the owner cross-check.
      '--dump-json',
      '--no-simulate',
      '-o',
      path.join(destDir, `${OUTPUT_STEM}.%(ext)s`),
      '--',
      this.canonical(url),
    ];
  }

  private toMetadata(info: YtDlpInfo): ReelMetadata {
    const channel = info.channel?.toLowerCase();
    const uploaderId = info.uploader_id?.toLowerCase();
    const owner =
      (channel && USERNAME_RE.test(channel) ? channel : null) ??
      (uploaderId && USERNAME_RE.test(uploaderId) && !/^\d+$/.test(uploaderId) ? uploaderId : null);
    return {
      ownerUsername: owner,
      caption: info.description ?? null,
      durationSec: typeof info.duration === 'number' ? info.duration : null,
      isVideo: info.vcodec ? info.vcodec !== 'none' : null,
      shortcode: info.id ?? null,
      mediaId: null,
      source: this.name,
    };
  }

  async resolveMetadata(url: string, signal?: AbortSignal): Promise<ReelMetadata | null> {
    const run = this.opts.run ?? runProcess;
    const res = await run(this.opts.ytDlpPath, this.metadataArgs(url), {
      timeoutMs: this.opts.timeoutMs,
      env: safeChildEnv(),
      maxOutputBytes: 4 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    if (res.timedOut) throw new AppError('TIMEOUT', 'yt-dlp timed out', { retryable: true });
    if (res.exitCode !== 0) throw mapYtDlpError(res.stderr);
    try {
      return this.toMetadata(JSON.parse(res.stdout) as YtDlpInfo);
    } catch {
      throw new AppError('YTDLP_ERROR', 'yt-dlp returned invalid JSON');
    }
  }

  async download(input: DownloadInput): Promise<DownloadResult> {
    const run = this.opts.run ?? runProcess;
    const res = await run(
      this.opts.ytDlpPath,
      this.downloadArgs(input.url, input.destDir, input.maxBytes),
      {
        timeoutMs: input.timeoutMs,
        env: safeChildEnv(),
        maxOutputBytes: 4 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    const produced = (await fs.readdir(input.destDir).catch(() => [] as string[])).filter((f) =>
      f.startsWith(OUTPUT_STEM),
    );
    const cleanup = () =>
      Promise.all(produced.map((f) => fs.rm(path.join(input.destDir, f), { force: true })));

    if (res.timedOut) {
      await cleanup();
      throw new AppError('TIMEOUT', 'yt-dlp timed out', { retryable: true });
    }
    if (res.exitCode !== 0) {
      await cleanup();
      throw mapYtDlpError(res.stderr);
    }
    const mp4 = produced.find((f) => f.endsWith('.mp4')) ?? produced[0];
    if (!mp4) throw new AppError('YTDLP_ERROR', 'yt-dlp reported success but produced no file');
    const filePath = path.join(input.destDir, mp4);
    const { size } = await fs.stat(filePath);
    if (size > input.maxBytes) {
      await cleanup();
      throw new AppError('FILE_TOO_LARGE', `File is ${size} bytes (limit ${input.maxBytes})`);
    }
    this.opts.logger.debug({ jobId: input.jobId, bytes: size }, 'yt-dlp download complete');
    let metadata: ReelMetadata | undefined;
    try {
      const line = res.stdout.trim().split('\n').pop() ?? '';
      metadata = this.toMetadata(JSON.parse(line) as YtDlpInfo);
    } catch {
      metadata = undefined; // metadata is optional for downloads
    }
    return { filePath, sizeBytes: size, ...(metadata ? { metadata } : {}) };
  }
}
