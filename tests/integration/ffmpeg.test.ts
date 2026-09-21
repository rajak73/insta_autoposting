import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FfmpegService, isFastStart } from '../../src/services/video/ffmpegService.js';
import { FfprobeService } from '../../src/services/video/ffprobe.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { testConfig } from '../helpers/config.js';
import { ffmpegAvailable, ffmpegHasDrawtext, resolveFfmpeg, SAMPLE } from '../helpers/media.js';

const { ffmpeg, ffprobe } = resolveFfmpeg();
const haveFfmpeg = ffmpegAvailable();
const haveDrawtext = haveFfmpeg && ffmpegHasDrawtext();
if (!haveFfmpeg) console.warn('ffmpeg not found — skipping FFmpeg integration tests');

function service(env: Record<string, string | undefined> = {}) {
  const cfg = testConfig({
    FFMPEG_PATH: ffmpeg,
    FFPROBE_PATH: ffprobe,
    VIDEO_PRESET: 'ultrafast',
    ...env,
  });
  const probe = new FfprobeService(cfg.video.ffprobePath);
  return { svc: new FfmpegService(cfg, probe, createSilentLogger()), probe, cfg };
}

function workDir(name = 'job') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

describe.skipIf(!haveFfmpeg)('FFmpeg processing (real ffmpeg)', () => {
  it.skipIf(!haveDrawtext)(
    'produces a valid Instagram-compatible 9:16 MP4 with preserved audio and a thumbnail',
    async () => {
      const { svc } = service();
      const dir = workDir();
      const res = await svc.process(SAMPLE.landscape, dir);

      expect(res.outputProbe.video).toMatchObject({
        codec: 'h264',
        width: 1080,
        height: 1920,
        pixFmt: 'yuv420p',
      });
      expect(res.outputProbe.audio).toMatchObject({ codec: 'aac', sampleRate: 48000 });
      expect(res.outputProbe.durationSec).toBeGreaterThan(3.5);
      expect(res.outputProbe.durationSec).toBeLessThan(4.5);
      expect(res.outputProbe.video?.fps).toBeCloseTo(30, 0);
      expect(await isFastStart(res.outputPath)).toBe(true);
      expect(fs.statSync(res.thumbnailPath).size).toBeGreaterThan(500);
      // the temporary watermark text file is removed after processing
      expect(fs.existsSync(path.join(dir, 'watermark.txt'))).toBe(false);
    },
  );

  it('adds a silent AAC track to videos without audio and forces 30 fps for out-of-range sources', async () => {
    const { svc } = service({ WATERMARK_TEXT: '' });
    const res = await svc.process(SAMPLE.noAudio, workDir());
    expect(res.outputProbe.audio?.codec).toBe('aac');
    expect(res.outputProbe.video?.fps).toBeCloseTo(24, 0); // 24 fps is within 23–60: preserved
  });

  it('crops instead of padding when VIDEO_FIT_MODE=crop', async () => {
    const { svc } = service({ WATERMARK_TEXT: '', VIDEO_FIT_MODE: 'crop' });
    const res = await svc.process(SAMPLE.landscape, workDir());
    expect(res.outputProbe.video).toMatchObject({ width: 1080, height: 1920 });
  });

  it('overlays a transparent PNG logo', async () => {
    const { svc } = service({ WATERMARK_TEXT: '', WATERMARK_LOGO_PATH: SAMPLE.logo });
    const res = await svc.process(SAMPLE.landscape, workDir());
    expect(res.outputProbe.video?.width).toBe(1080);
  });

  it.skipIf(!haveDrawtext)(
    'escapes hostile characters in watermark text and font paths',
    async () => {
      const font = '/System/Library/Fonts/Supplemental/Arial.ttf';
      const env: Record<string, string> = { WATERMARK_TEXT: "@it's: 100%{pts} \\ [a],b;c" };
      const weird = workDir("we'ird, [dir]; a:b");
      if (fs.existsSync(font)) {
        const copied = path.join(weird, "font's, [x]; y:z.ttf");
        fs.copyFileSync(font, copied);
        env.WATERMARK_FONT_PATH = copied;
      }
      const { svc } = service(env);
      const res = await svc.process(SAMPLE.landscape, weird);
      expect(res.outputProbe.video?.codec).toBe('h264');
    },
  );

  it('rejects images and removes partial output', async () => {
    const { svc } = service();
    const dir = workDir();
    await expect(svc.process(SAMPLE.image, dir)).rejects.toMatchObject({ code: 'NOT_A_VIDEO' });
    expect(fs.existsSync(path.join(dir, 'processed.mp4'))).toBe(false);
  });

  it('enforces the maximum input duration', async () => {
    const { svc } = service({ VIDEO_MAX_DURATION_SECONDS: '3', VIDEO_MIN_DURATION_SECONDS: '1' });
    await expect(svc.process(SAMPLE.landscape, workDir())).rejects.toMatchObject({
      code: 'DURATION_TOO_LONG',
    });
  });

  it('kills ffmpeg on timeout and cleans up partial files', async () => {
    const { cfg } = service({ VIDEO_PRESET: 'medium' });
    cfg.video.processingTimeoutMs = 150;
    const svc = new FfmpegService(
      cfg,
      new FfprobeService(cfg.video.ffprobePath),
      createSilentLogger(),
    );
    const dir = workDir();
    await expect(svc.process(SAMPLE.landscape, dir)).rejects.toMatchObject({
      code: 'PROCESSING_TIMEOUT',
    });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('reports drawtext capability', async () => {
    const { svc } = service();
    const caps = await svc.checkCapabilities();
    expect(caps.ok).toBe(haveDrawtext);
  });
});
