import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DirectVideoAttachmentDownloader } from '../../src/services/downloaders/directVideoDownloader.js';
import {
  DownloaderChain,
  DownloadFailedError,
} from '../../src/services/downloaders/downloaderChain.js';
import { InstaloaderDownloader } from '../../src/services/downloaders/instaloaderDownloader.js';
import type { ReelDownloader } from '../../src/services/downloaders/types.js';
import {
  YtDlpDownloader,
  YTDLP_SAFETY_FLAGS,
} from '../../src/services/downloaders/ytDlpDownloader.js';
import { SourceVerifier } from '../../src/services/jobs/sourceVerifier.js';
import type { ProbeResult } from '../../src/services/video/ffprobe.js';
import { AppError } from '../../src/utils/errors.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { DEFAULT_MEDIA_HOST_SUFFIXES } from '../../src/utils/urlSafety.js';
import { fakeFetch, publicResolver, runResult, videoResponse } from '../helpers/fakes.js';

const logger = createSilentLogger();
const PERMALINK = 'https://www.instagram.com/reel/CtYF7Tqr7Ju/';
const CDN = 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=sig';

const goodProbe: ProbeResult = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationSec: 10,
  sizeBytes: 10,
  bitRate: 1000,
  video: {
    codec: 'h264',
    width: 720,
    height: 1280,
    displayWidth: 720,
    displayHeight: 1280,
    rotation: 0,
    fps: 30,
    pixFmt: 'yuv420p',
  },
  audio: { codec: 'aac', sampleRate: 44100, channels: 2 },
};

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'));
}

/** Adapter double that writes a file (or fails) — no network, no subprocess. */
function fakeAdapter(
  name: 'instaloader' | 'yt-dlp' | 'direct',
  behaviour: 'ok' | 'fail' | 'not-video',
  handles = true,
): ReelDownloader & { downloads: number } {
  const a = {
    name,
    downloads: 0,
    canHandle: async () => handles,
    async download(input: { destDir: string }) {
      a.downloads++;
      if (behaviour === 'fail')
        throw new AppError(
          `${name.toUpperCase()}_LOGIN_REQUIRED`,
          `login required for https://x.com/?token=SECRET`,
        );
      const filePath = path.join(input.destDir, `${name}.mp4`);
      fs.writeFileSync(filePath, behaviour === 'not-video' ? 'PNG' : 'MP4DATA');
      return { filePath, sizeBytes: 7 };
    },
  };
  return a;
}

const probeByContent = async (file: string): Promise<ProbeResult> =>
  fs.readFileSync(file, 'utf8') === 'PNG'
    ? { ...goodProbe, formatName: 'png_pipe', video: { ...goodProbe.video!, codec: 'png' } }
    : goodProbe;

describe('DownloaderChain (fallback)', () => {
  it('falls back from a failing adapter to the next one, in configured order', async () => {
    const insta = fakeAdapter('instaloader', 'fail');
    const ytdlp = fakeAdapter('yt-dlp', 'fail');
    const direct = fakeAdapter('direct', 'ok');
    const chain = new DownloaderChain(
      [insta, ytdlp, direct],
      probeByContent,
      { maxBytes: 1000, timeoutMs: 15_000 },
      logger,
    );
    const res = await chain.download('job', { permalink: PERMALINK, attachmentUrl: CDN }, tmpDir());
    expect(res.adapter).toBe('direct');
    expect([insta.downloads, ytdlp.downloads, direct.downloads]).toEqual([1, 1, 1]);
    expect(res.attempts.map((a) => `${a.adapter}:${a.ok}`)).toEqual([
      'instaloader:false',
      'yt-dlp:false',
      'direct:true',
    ]);
    // error messages are sanitized (no tokens/query strings)
    expect(res.attempts[0]!.message).not.toContain('SECRET');
  });

  it('stops at the first adapter that succeeds', async () => {
    const insta = fakeAdapter('instaloader', 'ok');
    const direct = fakeAdapter('direct', 'ok');
    const chain = new DownloaderChain(
      [insta, direct],
      probeByContent,
      { maxBytes: 1000, timeoutMs: 15_000 },
      logger,
    );
    const res = await chain.download('job', { permalink: PERMALINK }, tmpDir());
    expect(res.adapter).toBe('instaloader');
    expect(direct.downloads).toBe(0);
  });

  it('rejects files ffprobe does not recognise as video and deletes them', async () => {
    const dir = tmpDir();
    const insta = fakeAdapter('instaloader', 'not-video');
    const direct = fakeAdapter('direct', 'ok');
    const chain = new DownloaderChain(
      [insta, direct],
      probeByContent,
      { maxBytes: 1000, timeoutMs: 15_000 },
      logger,
    );
    const res = await chain.download('job', { permalink: PERMALINK }, dir);
    expect(res.adapter).toBe('direct');
    expect(res.attempts[0]!.errorCode).toBe('NOT_A_VIDEO');
    expect(fs.existsSync(path.join(dir, 'instaloader.mp4'))).toBe(false);
  });

  it('enforces the maximum file size on adapter output', async () => {
    const chain = new DownloaderChain(
      [fakeAdapter('direct', 'ok')],
      probeByContent,
      { maxBytes: 3, timeoutMs: 15_000 },
      logger,
    );
    await expect(chain.download('job', { attachmentUrl: CDN }, tmpDir())).rejects.toBeInstanceOf(
      DownloadFailedError,
    );
  });

  it('throws DownloadFailedError with every attempt when all adapters fail', async () => {
    const chain = new DownloaderChain(
      [
        fakeAdapter('instaloader', 'fail'),
        fakeAdapter('yt-dlp', 'fail'),
        fakeAdapter('direct', 'ok', false),
      ],
      probeByContent,
      { maxBytes: 1000, timeoutMs: 15_000 },
      logger,
    );
    const err = await chain
      .download('job', { permalink: PERMALINK }, tmpDir())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DownloadFailedError);
    expect((err as DownloadFailedError).attempts.map((a) => a.errorCode)).toEqual([
      'INSTALOADER_LOGIN_REQUIRED',
      'YT-DLP_LOGIN_REQUIRED',
      'NOT_APPLICABLE',
    ]);
  });
});

describe('InstaloaderDownloader', () => {
  const helperOk = {
    ok: true,
    shortcode: 'CtYF7Tqr7Ju',
    mediaid: '3123272407380374126',
    owner_username: 'Allowed_Creator',
    is_video: true,
    video_url: 'https://scontent.cdninstagram.com/v/t50/video.mp4?oh=abc',
    caption: 'Original caption',
    video_duration: 12.5,
    typename: 'GraphVideo',
  };

  it('invokes the Python helper with an argument vector and resolves metadata', async () => {
    const run = vi.fn(async () => runResult({ stdout: JSON.stringify(helperOk) }));
    const d = new InstaloaderDownloader({
      pythonPath: 'python3',
      helperPath: '/app/scripts/instaloader_helper.py',
      timeoutMs: 15_000,
      mediaHostSuffixes: DEFAULT_MEDIA_HOST_SUFFIXES,
      logger,
      run,
    });
    const meta = await d.resolveMetadata(PERMALINK);
    expect(meta?.ownerUsername).toBe('allowed_creator');
    expect(meta?.caption).toBe('Original caption');
    expect(run).toHaveBeenCalledWith(
      'python3',
      ['/app/scripts/instaloader_helper.py', 'meta', 'CtYF7Tqr7Ju'],
      expect.any(Object),
    );
    // cached: a second lookup does not spawn again
    await d.resolveMetadata(PERMALINK);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('downloads the CDN video through the allowlisted HTTP client', async () => {
    const run = vi.fn(async () => runResult({ stdout: JSON.stringify(helperOk) }));
    const fetchImpl = fakeFetch({
      'https://scontent.cdninstagram.com/': () => videoResponse('VIDEO'),
    });
    const d = new InstaloaderDownloader({
      pythonPath: 'python3',
      helperPath: 'h.py',
      timeoutMs: 15_000,
      mediaHostSuffixes: DEFAULT_MEDIA_HOST_SUFFIXES,
      logger,
      run,
      fetchImpl,
      resolver: publicResolver,
    });
    const res = await d.download({
      jobId: 'j',
      url: PERMALINK,
      ref: {},
      destDir: tmpDir(),
      maxBytes: 100,
      timeoutMs: 15_000,
    });
    expect(fs.readFileSync(res.filePath, 'utf8')).toBe('VIDEO');
    expect(res.metadata?.ownerUsername).toBe('allowed_creator');
  });

  it('maps helper errors to stable codes (e.g. login required → no login attempted)', async () => {
    const run = vi.fn(async () =>
      runResult({
        exitCode: 2,
        stdout: JSON.stringify({
          ok: false,
          error_code: 'LOGIN_REQUIRED',
          message: 'Login required',
        }),
      }),
    );
    const d = new InstaloaderDownloader({
      pythonPath: 'p',
      helperPath: 'h',
      timeoutMs: 15_000,
      mediaHostSuffixes: [],
      logger,
      run,
    });
    await expect(d.resolveMetadata(PERMALINK)).rejects.toMatchObject({
      code: 'INSTALOADER_LOGIN_REQUIRED',
    });
  });

  it('only handles instagram.com permalinks', async () => {
    const d = new InstaloaderDownloader({
      pythonPath: 'p',
      helperPath: 'h',
      timeoutMs: 1,
      mediaHostSuffixes: [],
      logger,
    });
    expect(await d.canHandle(PERMALINK)).toBe(true);
    expect(await d.canHandle(CDN)).toBe(false);
  });
});

describe('YtDlpDownloader', () => {
  const d = new YtDlpDownloader({
    ytDlpPath: 'yt-dlp',
    ffmpegPath: '/opt/ffmpeg',
    timeoutMs: 15_000,
    logger,
  });

  it('always disables config files, cookies and browser profiles', () => {
    for (const args of [d.metadataArgs(PERMALINK), d.downloadArgs(PERMALINK, '/tmp/job', 1000)]) {
      for (const flag of ['--ignore-config', '--no-cookies', '--no-cookies-from-browser']) {
        expect(args).toContain(flag);
      }
      expect(args.join(' ')).not.toMatch(
        /--cookies(?!-from-browser)\s|--cookies-from-browser\s|--username|--password/,
      );
      // the URL is the last argument, after "--", so it can never be parsed as an option
      expect(args.at(-2)).toBe('--');
      expect(args.at(-1)).toBe('https://www.instagram.com/reel/CtYF7Tqr7Ju/');
    }
    expect(YTDLP_SAFETY_FLAGS).toContain('--no-cookies');
  });

  it('passes the size limit and writes into the job directory', () => {
    const args = d.downloadArgs(
      'https://instagram.com/reels/CtYF7Tqr7Ju?igsh=zz',
      '/tmp/job',
      5000,
    );
    expect(args[args.indexOf('--max-filesize') + 1]).toBe('5000');
    expect(args[args.indexOf('-o') + 1]).toBe('/tmp/job/source-ytdlp.%(ext)s');
    expect(args[args.indexOf('--playlist-items') + 1]).toBe('1');
    expect(args).toContain('--ffmpeg-location');
  });

  it('reads the owner username from the "channel" field', async () => {
    const run = vi.fn(async () =>
      runResult({
        stdout: JSON.stringify({
          id: 'CtYF7Tqr7Ju',
          channel: 'Allowed_Creator',
          uploader_id: '25025320',
          description: 'cap',
          duration: 9,
        }),
      }),
    );
    const y = new YtDlpDownloader({
      ytDlpPath: 'yt-dlp',
      ffmpegPath: 'ffmpeg',
      timeoutMs: 15_000,
      logger,
      run,
    });
    const meta = await y.resolveMetadata(PERMALINK);
    expect(meta?.ownerUsername).toBe('allowed_creator');
  });

  it('maps login-required failures', async () => {
    const run = vi.fn(async () =>
      runResult({
        exitCode: 1,
        stderr:
          'ERROR: [Instagram] x: Requested content is not available, rate-limit reached or login required',
      }),
    );
    const y = new YtDlpDownloader({
      ytDlpPath: 'yt-dlp',
      ffmpegPath: 'ffmpeg',
      timeoutMs: 15_000,
      logger,
      run,
    });
    await expect(y.resolveMetadata(PERMALINK)).rejects.toMatchObject({
      code: 'YTDLP_LOGIN_REQUIRED',
    });
  });
});

describe('DirectVideoAttachmentDownloader', () => {
  it('handles only allowlisted Meta CDN hosts', async () => {
    const d = new DirectVideoAttachmentDownloader(DEFAULT_MEDIA_HOST_SUFFIXES);
    expect(await d.canHandle(CDN)).toBe(true);
    expect(await d.canHandle('https://scontent-lhr8-1.cdninstagram.com/v.mp4')).toBe(true);
    expect(await d.canHandle(PERMALINK)).toBe(false);
    expect(await d.canHandle('https://evil.example/v.mp4')).toBe(false);
    expect(await d.canHandle('http://lookaside.fbsbx.com/x')).toBe(false);
  });
});

describe('SourceVerifier (source-owner allowlisting)', () => {
  const allow = new Set(['allowed_creator']);
  const meta = (owner: string | null) => ({
    metadata:
      owner === null
        ? null
        : {
            ownerUsername: owner,
            caption: null,
            durationSec: null,
            isVideo: true,
            shortcode: null,
            mediaId: null,
            source: 'instaloader' as const,
          },
    attempts: [],
  });

  it('allows allowlisted owners (case-insensitive)', async () => {
    const v = await new SourceVerifier(async () => meta('Allowed_Creator'), allow).verify({
      permalink: PERMALINK,
    });
    expect(v.status).toBe('allowed');
  });

  it('rejects owners not on the allowlist', async () => {
    const v = await new SourceVerifier(async () => meta('someone_else'), allow).verify({
      permalink: PERMALINK,
    });
    expect(v).toMatchObject({ status: 'not_allowed', owner: 'someone_else' });
  });

  it('reports unverified when no owner can be resolved', async () => {
    const v = await new SourceVerifier(async () => meta(null), allow).verify({
      attachmentUrl: CDN,
    });
    expect(v.status).toBe('unverified');
  });
});
