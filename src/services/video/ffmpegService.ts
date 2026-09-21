import fs from 'node:fs/promises';
import type { AppConfig } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import { jobFile, removeQuietly } from '../../utils/fsSafe.js';
import type { Logger } from '../../utils/logger.js';
import { runProcess, safeChildEnv, summarizeStderr } from '../../utils/subprocess.js';
import { sanitizeWatermarkText } from './escape.js';
import { assertRealVideo, type FfprobeService, type ProbeResult } from './ffprobe.js';
import { buildFilterGraph, chooseTargetFps } from './filterGraph.js';

export interface ProcessResult {
  outputPath: string;
  thumbnailPath: string;
  sourceProbe: ProbeResult;
  outputProbe: ProbeResult;
}

export interface BuildArgsInput {
  inputPath: string;
  outputPath: string;
  probe: ProbeResult;
  video: AppConfig['video'];
  watermark: AppConfig['watermark'];
  textFile: string | null;
}

/** Pure construction of the ffmpeg argument vector (unit-tested; no shell involved). */
export function buildFfmpegArgs(i: BuildArgsInput): string[] {
  const v = i.video;
  const hasAudio = i.probe.audio !== null;
  const addSilent = !hasAudio && v.addSilentAudio;
  const inputs: string[] = ['-i', i.inputPath];
  let nextIndex = 1;

  let logo: { inputIndex: number } | null = null;
  if (i.watermark.logoPath) {
    inputs.push('-i', i.watermark.logoPath);
    logo = { inputIndex: nextIndex++ };
  }
  let silentIndex: number | null = null;
  if (addSilent) {
    inputs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
    silentIndex = nextIndex;
  }

  const sourceFps = i.probe.video?.fps ?? null;
  const targetFps = chooseTargetFps(sourceFps);
  const gopFps = targetFps ?? sourceFps ?? 30;

  const graph = buildFilterGraph({
    width: v.width,
    height: v.height,
    fitMode: v.fitMode,
    padColor: v.padColor,
    brightness: v.brightness,
    saturation: v.saturation,
    contrast: v.contrast,
    targetFps,
    text: i.textFile
      ? {
          textFile: i.textFile,
          fontFile: i.watermark.fontPath,
          fontSize: Math.round((i.watermark.fontSize * v.width) / 1080),
          opacity: i.watermark.opacity,
          position: i.watermark.position,
        }
      : null,
    logo: logo
      ? {
          inputIndex: logo.inputIndex,
          widthRatio: i.watermark.logoWidthRatio,
          opacity: i.watermark.opacity,
          position: i.watermark.position,
        }
      : null,
  });

  const audioMap = hasAudio
    ? ['-map', '0:a:0']
    : silentIndex !== null
      ? ['-map', `${silentIndex}:a:0`]
      : [];
  const audioCodec = audioMap.length
    ? ['-c:a', 'aac', '-b:a', `${v.audioBitrateKbps}k`, '-ar', '48000', '-ac', '2']
    : ['-an'];

  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    ...inputs,
    '-filter_complex',
    graph.filterComplex,
    '-map',
    graph.videoOutLabel,
    ...audioMap,
    '-c:v',
    'libx264',
    '-preset',
    v.preset,
    '-crf',
    String(v.crf),
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p',
    '-maxrate',
    '20M',
    '-bufsize',
    '40M',
    '-g',
    String(Math.max(1, Math.round(gopFps * 2))),
    '-fps_mode',
    'cfr',
    ...audioCodec,
    // Never exceed the configured maximum, even if probing under-reported the duration.
    '-t',
    String(v.maxDurationSec),
    ...(addSilent ? ['-shortest'] : []),
    // Strip source metadata (location, device, etc.).
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    // Instagram requires the moov atom first and no edit lists.
    '-movflags',
    '+faststart',
    '-use_editlist',
    '0',
    '-f',
    'mp4',
    i.outputPath,
  ];
}

export function buildThumbnailArgs(videoPath: string, thumbPath: string, atSec: number): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-ss',
    atSec.toFixed(2),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=540:-2',
    '-q:v',
    '3',
    thumbPath,
  ];
}

/** True if the MP4's `moov` box precedes `mdat` (fast start). Reads box headers only. */
export async function isFastStart(file: string): Promise<boolean> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    let offset = 0;
    const header = Buffer.alloc(16);
    while (offset + 8 <= size) {
      await fh.read(header, 0, 16, offset);
      let boxSize = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      if (boxSize === 1) boxSize = Number(header.readBigUInt64BE(8));
      if (boxSize < 8) return false;
      offset += boxSize;
    }
    return false;
  } finally {
    await fh.close();
  }
}

export class FfmpegService {
  constructor(
    private readonly cfg: Pick<AppConfig, 'video' | 'watermark'>,
    private readonly ffprobe: FfprobeService,
    private readonly logger: Logger,
  ) {}

  /** Check the ffmpeg binary and, when a text watermark is configured, drawtext support. */
  async checkCapabilities(): Promise<{ ok: boolean; problems: string[] }> {
    const problems: string[] = [];
    try {
      const res = await runProcess(this.cfg.video.ffmpegPath, ['-hide_banner', '-filters'], {
        timeoutMs: 15_000,
      });
      if (res.exitCode !== 0) problems.push('ffmpeg -filters failed');
      if (this.cfg.watermark.text && !/\sdrawtext\s/.test(res.stdout)) {
        problems.push(
          'ffmpeg lacks the drawtext filter (built without libfreetype). On macOS: brew install ffmpeg-full and set FFMPEG_PATH/FFPROBE_PATH to /opt/homebrew/opt/ffmpeg-full/bin/…',
        );
      }
      for (const f of ['scale', 'pad', 'crop', 'eq', 'overlay']) {
        if (!new RegExp(`\\s${f}\\s`).test(res.stdout))
          problems.push(`ffmpeg lacks the ${f} filter`);
      }
    } catch (err) {
      problems.push(
        `ffmpeg not runnable at ${this.cfg.video.ffmpegPath}: ${(err as Error).message}`,
      );
    }
    return { ok: problems.length === 0, problems };
  }

  /** Validate limits on the source before spending CPU on it. */
  validateSource(probe: ProbeResult, sizeBytes: number): void {
    assertRealVideo(probe);
    const v = this.cfg.video;
    if (sizeBytes > v.maxInputBytes) {
      throw new AppError(
        'FILE_TOO_LARGE',
        `Source is ${Math.round(sizeBytes / 1e6)} MB (limit ${Math.round(v.maxInputBytes / 1e6)} MB)`,
      );
    }
    if (probe.durationSec > v.maxDurationSec) {
      throw new AppError(
        'DURATION_TOO_LONG',
        `Video is ${Math.round(probe.durationSec)}s (limit ${v.maxDurationSec}s)`,
      );
    }
    if (probe.durationSec < v.minDurationSec) {
      throw new AppError(
        'DURATION_TOO_SHORT',
        `Video is ${probe.durationSec.toFixed(1)}s (minimum ${v.minDurationSec}s)`,
      );
    }
  }

  async process(inputPath: string, workDir: string, signal?: AbortSignal): Promise<ProcessResult> {
    const sourceProbe = await this.ffprobe.probe(inputPath, signal);
    const { size } = await fs.stat(inputPath);
    this.validateSource(sourceProbe, size);

    const outputPath = jobFile(workDir, 'processed.mp4');
    const thumbnailPath = jobFile(workDir, 'thumbnail.jpg');
    let textFile: string | null = null;
    const text = sanitizeWatermarkText(this.cfg.watermark.text);
    if (text) {
      textFile = jobFile(workDir, 'watermark.txt');
      await fs.writeFile(textFile, text, { encoding: 'utf8', mode: 0o600 });
    }

    const args = buildFfmpegArgs({
      inputPath,
      outputPath,
      probe: sourceProbe,
      video: this.cfg.video,
      watermark: this.cfg.watermark,
      textFile,
    });

    try {
      const res = await runProcess(this.cfg.video.ffmpegPath, args, {
        timeoutMs: this.cfg.video.processingTimeoutMs,
        env: safeChildEnv(),
        ...(signal ? { signal } : {}),
      });
      if (res.aborted) throw new AppError('ABORTED', 'Processing aborted');
      if (res.timedOut)
        throw new AppError('PROCESSING_TIMEOUT', 'FFmpeg exceeded the processing timeout');
      if (res.exitCode !== 0) {
        throw new AppError('FFMPEG_FAILED', `FFmpeg failed: ${summarizeStderr(res.stderr)}`);
      }

      const outputProbe = await this.ffprobe.probe(outputPath, signal);
      this.validateOutput(outputProbe, sourceProbe);
      const outSize = (await fs.stat(outputPath)).size;
      if (outSize > this.cfg.video.maxOutputBytes) {
        throw new AppError('OUTPUT_TOO_LARGE', `Output is ${Math.round(outSize / 1e6)} MB`);
      }
      if (!(await isFastStart(outputPath))) {
        throw new AppError('FFMPEG_FAILED', 'Output is not fast-start (moov after mdat)');
      }

      const thumbAt = Math.min(1, outputProbe.durationSec / 2);
      const thumb = await runProcess(
        this.cfg.video.ffmpegPath,
        buildThumbnailArgs(outputPath, thumbnailPath, thumbAt),
        {
          timeoutMs: 60_000,
          env: safeChildEnv(),
          ...(signal ? { signal } : {}),
        },
      );
      if (thumb.exitCode !== 0) {
        throw new AppError(
          'THUMBNAIL_FAILED',
          `Thumbnail failed: ${summarizeStderr(thumb.stderr)}`,
        );
      }
      this.logger.info(
        {
          durationSec: outputProbe.durationSec,
          bytes: outSize,
          width: outputProbe.video?.width,
          height: outputProbe.video?.height,
        },
        'video processed',
      );
      return { outputPath, thumbnailPath, sourceProbe, outputProbe };
    } catch (err) {
      // Never leave partial outputs behind.
      await Promise.all([removeQuietly(outputPath), removeQuietly(thumbnailPath)]);
      throw err;
    } finally {
      await removeQuietly(textFile);
    }
  }

  private validateOutput(out: ProbeResult, src: ProbeResult): void {
    const v = this.cfg.video;
    if (out.video?.codec !== 'h264')
      throw new AppError('FFMPEG_FAILED', 'Output video is not H.264');
    if (out.video.width !== v.width || out.video.height !== v.height) {
      throw new AppError(
        'FFMPEG_FAILED',
        `Output is ${out.video.width}x${out.video.height}, expected ${v.width}x${v.height}`,
      );
    }
    if ((src.audio || v.addSilentAudio) && out.audio?.codec !== 'aac') {
      throw new AppError('FFMPEG_FAILED', 'Output audio is not AAC');
    }
  }
}
