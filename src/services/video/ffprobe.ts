import { AppError } from '../../utils/errors.js';
import { runProcess, safeChildEnv, summarizeStderr } from '../../utils/subprocess.js';

export interface ProbeResult {
  formatName: string;
  durationSec: number;
  sizeBytes: number;
  bitRate: number | null;
  video: {
    codec: string;
    width: number;
    height: number;
    /** Dimensions after applying rotation metadata (what the viewer sees). */
    displayWidth: number;
    displayHeight: number;
    rotation: number;
    fps: number | null;
    pixFmt: string | null;
  } | null;
  audio: { codec: string; sampleRate: number | null; channels: number | null } | null;
}

interface RawStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  pix_fmt?: string;
  sample_rate?: string;
  channels?: number;
  tags?: Record<string, string>;
  side_data_list?: { rotation?: number }[];
  disposition?: { attached_pic?: number };
}

interface RawProbe {
  streams?: RawStream[];
  format?: { format_name?: string; duration?: string; size?: string; bit_rate?: string };
}

const IMAGE_CODECS = new Set(['mjpeg', 'png', 'bmp', 'webp', 'tiff', 'gif', 'jpegls', 'jpeg2000']);

function parseRate(rate: string | undefined): number | null {
  if (!rate) return null;
  const [n, d] = rate.split('/').map(Number);
  if (!n || !d) return null;
  const v = n / d;
  return Number.isFinite(v) && v > 0 && v < 1000 ? Math.round(v * 1000) / 1000 : null;
}

/** Pure parser for `ffprobe -print_format json -show_format -show_streams` output. */
export function parseProbeOutput(json: string): ProbeResult {
  let raw: RawProbe;
  try {
    raw = JSON.parse(json) as RawProbe;
  } catch {
    throw new AppError('PROBE_FAILED', 'ffprobe returned invalid JSON');
  }
  const streams = raw.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');

  let video: ProbeResult['video'] = null;
  if (v?.codec_name && v.width && v.height) {
    const rotationRaw =
      v.side_data_list?.find((sd) => typeof sd.rotation === 'number')?.rotation ??
      (v.tags?.rotate ? Number(v.tags.rotate) : 0);
    const rotation = ((Math.round(rotationRaw) % 360) + 360) % 360;
    const swap = rotation === 90 || rotation === 270;
    video = {
      codec: v.codec_name,
      width: v.width,
      height: v.height,
      displayWidth: swap ? v.height : v.width,
      displayHeight: swap ? v.width : v.height,
      rotation,
      fps: parseRate(v.avg_frame_rate) ?? parseRate(v.r_frame_rate),
      pixFmt: v.pix_fmt ?? null,
    };
  }
  return {
    formatName: raw.format?.format_name ?? 'unknown',
    durationSec: Number(raw.format?.duration ?? 0) || 0,
    sizeBytes: Number(raw.format?.size ?? 0) || 0,
    bitRate: raw.format?.bit_rate ? Number(raw.format.bit_rate) : null,
    video,
    audio: a?.codec_name
      ? {
          codec: a.codec_name,
          sampleRate: a.sample_rate ? Number(a.sample_rate) : null,
          channels: a.channels ?? null,
        }
      : null,
  };
}

/** Reject files that are not real, playable videos (images, audio-only, zero-length). */
export function assertRealVideo(probe: ProbeResult): asserts probe is ProbeResult & {
  video: NonNullable<ProbeResult['video']>;
} {
  if (!probe.video) throw new AppError('NOT_A_VIDEO', 'File has no video stream');
  if (IMAGE_CODECS.has(probe.video.codec) || /image2|_pipe/.test(probe.formatName)) {
    throw new AppError('NOT_A_VIDEO', `File is an image (${probe.video.codec}), not a video`);
  }
  if (!(probe.durationSec > 0)) throw new AppError('NOT_A_VIDEO', 'Video has no duration');
}

export class FfprobeService {
  constructor(
    private readonly ffprobePath: string,
    private readonly timeoutMs = 30_000,
  ) {}

  async probe(file: string, signal?: AbortSignal): Promise<ProbeResult> {
    const res = await runProcess(
      this.ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-i', file],
      { timeoutMs: this.timeoutMs, env: safeChildEnv(), ...(signal ? { signal } : {}) },
    );
    if (res.timedOut) throw new AppError('PROBE_FAILED', 'ffprobe timed out');
    if (res.exitCode !== 0) {
      throw new AppError(
        'NOT_A_VIDEO',
        `ffprobe could not read the file: ${summarizeStderr(res.stderr)}`,
      );
    }
    return parseProbeOutput(res.stdout);
  }
}
