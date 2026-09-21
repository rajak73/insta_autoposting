import type { Logger } from '../../utils/logger.js';
import { AppError } from '../../utils/errors.js';
import { jobFile } from '../../utils/fsSafe.js';
import { downloadToFile } from '../../utils/httpDownload.js';
import { parseInstagramPermalink } from '../../utils/instagramUrls.js';
import { sanitizeText } from '../../utils/redact.js';
import {
  runProcess,
  safeChildEnv,
  summarizeStderr,
  type RunResult,
} from '../../utils/subprocess.js';
import type { HostResolver } from '../../utils/urlSafety.js';
import type { DownloadInput, DownloadResult, ReelDownloader, ReelMetadata } from './types.js';

interface HelperOk {
  ok: true;
  shortcode: string;
  mediaid: string;
  owner_username: string | null;
  is_video: boolean;
  video_url: string | null;
  caption: string | null;
  video_duration: number | null;
  typename: string | null;
}
interface HelperErr {
  ok: false;
  error_code: string;
  message: string;
}

export type ProcessRunner = typeof runProcess;

const CACHE_TTL_MS = 10 * 60_000;

/**
 * Uses Instaloader (anonymous, public posts only — see scripts/instaloader_helper.py)
 * to resolve a Reel's owner/caption and its CDN video URL; the video itself is then
 * streamed by our own size-limited, host-allowlisted HTTP downloader.
 */
export class InstaloaderDownloader implements ReelDownloader {
  readonly name = 'instaloader' as const;
  private readonly cache = new Map<string, { at: number; value: HelperOk }>();

  constructor(
    private readonly opts: {
      pythonPath: string;
      helperPath: string;
      timeoutMs: number;
      mediaHostSuffixes: readonly string[];
      logger: Logger;
      run?: ProcessRunner;
      fetchImpl?: typeof fetch;
      resolver?: HostResolver;
    },
  ) {}

  canHandle(url: string): Promise<boolean> {
    return Promise.resolve(parseInstagramPermalink(url) !== null);
  }

  private async fetchMeta(url: string, signal?: AbortSignal): Promise<HelperOk> {
    const link = parseInstagramPermalink(url);
    if (!link) throw new AppError('UNSUPPORTED_URL', 'Not an Instagram post/reel URL');
    const cached = this.cache.get(link.shortcode);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

    const run = this.opts.run ?? runProcess;
    let res: RunResult;
    try {
      res = await run(this.opts.pythonPath, [this.opts.helperPath, 'meta', link.shortcode], {
        timeoutMs: this.opts.timeoutMs,
        env: safeChildEnv(),
        maxOutputBytes: 512 * 1024,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      throw new AppError('INSTALOADER_UNAVAILABLE', 'Could not run the Instaloader helper', {
        cause: err,
      });
    }
    if (res.timedOut) throw new AppError('TIMEOUT', 'Instaloader timed out', { retryable: true });

    let parsed: HelperOk | HelperErr;
    try {
      const line = res.stdout.trim().split('\n').pop() ?? '';
      parsed = JSON.parse(line) as HelperOk | HelperErr;
    } catch {
      throw new AppError(
        'INSTALOADER_ERROR',
        `Instaloader helper failed (exit ${res.exitCode}): ${summarizeStderr(res.stderr)}`,
      );
    }
    if (!parsed.ok) {
      throw new AppError(`INSTALOADER_${parsed.error_code}`, sanitizeText(parsed.message, 300), {
        retryable: parsed.error_code === 'RATE_LIMITED' || parsed.error_code === 'CONNECTION',
      });
    }
    this.cache.set(link.shortcode, { at: Date.now(), value: parsed });
    return parsed;
  }

  async resolveMetadata(url: string, signal?: AbortSignal): Promise<ReelMetadata | null> {
    const m = await this.fetchMeta(url, signal);
    return {
      ownerUsername: m.owner_username?.toLowerCase() ?? null,
      caption: m.caption ?? null,
      durationSec: m.video_duration ?? null,
      isVideo: m.is_video,
      shortcode: m.shortcode,
      mediaId: m.mediaid,
      source: this.name,
    };
  }

  async download(input: DownloadInput): Promise<DownloadResult> {
    const m = await this.fetchMeta(input.url, input.signal);
    if (!m.is_video || !m.video_url) throw new AppError('NOT_A_VIDEO', 'This post is not a video');
    const dest = jobFile(input.destDir, 'source-instaloader.mp4');
    const res = await downloadToFile(m.video_url, dest, {
      maxBytes: input.maxBytes,
      timeoutMs: input.timeoutMs,
      allowedHostSuffixes: this.opts.mediaHostSuffixes,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
      ...(this.opts.resolver ? { resolver: this.opts.resolver } : {}),
    });
    this.opts.logger.debug(
      { jobId: input.jobId, bytes: res.bytes },
      'instaloader download complete',
    );
    return {
      filePath: dest,
      sizeBytes: res.bytes,
      metadata: {
        ownerUsername: m.owner_username?.toLowerCase() ?? null,
        caption: m.caption ?? null,
        durationSec: m.video_duration ?? null,
        isVideo: true,
        shortcode: m.shortcode,
        mediaId: m.mediaid,
        source: this.name,
      },
    };
  }
}
