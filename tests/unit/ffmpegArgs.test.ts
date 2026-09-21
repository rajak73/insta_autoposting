import { describe, expect, it } from 'vitest';
import {
  escapeFilterArg,
  escapeGraphValue,
  escapeOptionValue,
  sanitizeWatermarkText,
} from '../../src/services/video/escape.js';
import { buildFfmpegArgs, buildThumbnailArgs } from '../../src/services/video/ffmpegService.js';
import type { ProbeResult } from '../../src/services/video/ffprobe.js';
import { parseProbeOutput } from '../../src/services/video/ffprobe.js';
import {
  buildFilterGraph,
  chooseTargetFps,
  positionExpr,
} from '../../src/services/video/filterGraph.js';
import { testConfig } from '../helpers/config.js';

const probe = (over: Partial<ProbeResult> = {}): ProbeResult => ({
  formatName: 'mov,mp4',
  durationSec: 12,
  sizeBytes: 1000,
  bitRate: 1,
  video: {
    codec: 'h264',
    width: 1920,
    height: 1080,
    displayWidth: 1920,
    displayHeight: 1080,
    rotation: 0,
    fps: 29.97,
    pixFmt: 'yuv420p',
  },
  audio: { codec: 'aac', sampleRate: 44100, channels: 2 },
  ...over,
});

describe('filtergraph escaping', () => {
  it('follows the two-level escaping rules from the FFmpeg docs', () => {
    // Example from "Notes on filtergraph escaping" in the FFmpeg filters documentation.
    const text = "this is a 'string': may contain one, or more, special characters";
    expect(escapeOptionValue(text)).toBe(
      "this is a \\'string\\'\\: may contain one, or more, special characters",
    );
    expect(escapeGraphValue(escapeOptionValue(text))).toBe(
      "this is a \\\\\\'string\\\\\\'\\\\: may contain one\\, or more\\, special characters",
    );
  });

  it('escapes brackets and semicolons that would break the graph', () => {
    expect(escapeFilterArg('/fonts/a[b];c.ttf')).toBe('/fonts/a\\[b\\]\\;c.ttf');
  });

  it('rejects control characters', () => {
    expect(() => escapeFilterArg('/tmp/a\nb')).toThrow();
  });

  it('sanitizes watermark text (control chars, length)', () => {
    expect(sanitizeWatermarkText('  @me\n\t%{pts}  ')).toBe('@me %{pts}');
    expect(sanitizeWatermarkText('x'.repeat(100))).toHaveLength(60);
  });
});

describe('buildFilterGraph', () => {
  const base = {
    width: 1080,
    height: 1920,
    padColor: 'black',
    brightness: 0.02,
    saturation: 1.05,
    contrast: 1,
    targetFps: null,
  };

  it('pads without stretching (preserves aspect ratio)', () => {
    const g = buildFilterGraph({ ...base, fitMode: 'pad' });
    expect(g.filterComplex).toContain('scale=1080:1920:force_original_aspect_ratio=decrease');
    expect(g.filterComplex).toContain('pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black');
    expect(g.filterComplex).not.toContain('crop=');
    expect(g.filterComplex).toMatch(/\[vout\]$/);
  });

  it('crops to fill when configured', () => {
    const g = buildFilterGraph({ ...base, fitMode: 'crop' });
    expect(g.filterComplex).toContain('force_original_aspect_ratio=increase');
    expect(g.filterComplex).toContain('crop=1080:1920');
    expect(g.filterComplex).not.toContain('pad=');
  });

  it('applies the subtle colour adjustment before padding', () => {
    const g = buildFilterGraph({ ...base, fitMode: 'pad' });
    expect(g.filterComplex).toContain('eq=brightness=0.02:saturation=1.05:contrast=1');
    expect(g.filterComplex.indexOf('eq=')).toBeLessThan(g.filterComplex.indexOf('pad='));
  });

  it('adds a text watermark from a file with expansion disabled', () => {
    const g = buildFilterGraph({
      ...base,
      fitMode: 'pad',
      text: {
        textFile: '/tmp/job/watermark.txt',
        fontSize: 44,
        opacity: 0.85,
        position: 'bottom-left',
      },
    });
    expect(g.filterComplex).toContain(
      'drawtext=textfile=/tmp/job/watermark.txt:font=Sans:expansion=none',
    );
    // bottom-left inside the safe area: 6% from the left, 22% from the bottom
    expect(g.filterComplex).toContain('x=65:y=h-text_h-422');
  });

  it('overlays a logo and stacks it above text at the same anchor', () => {
    const g = buildFilterGraph({
      ...base,
      fitMode: 'pad',
      text: { textFile: '/t.txt', fontSize: 44, opacity: 0.8, position: 'bottom-left' },
      logo: { inputIndex: 1, widthRatio: 0.16, opacity: 0.8, position: 'bottom-left' },
    });
    expect(g.filterComplex).toContain('[1:v]format=rgba,scale=172:-1');
    expect(g.filterComplex).toMatch(/overlay=x=65:y=H-h-\d+/);
    const logoY = Number(/overlay=x=65:y=H-h-(\d+)/.exec(g.filterComplex)![1]);
    expect(logoY).toBeGreaterThan(422); // pushed up above the text line
  });

  it('keeps the bottom-right watermark clear of the action buttons', () => {
    const p = positionExpr(
      'bottom-right',
      { left: 65, right: 173, top: 230, bottom: 422 },
      { W: 'w', H: 'h', w: 'text_w', h: 'text_h' },
    );
    expect(p.x).toBe('w-text_w-173');
  });

  it('forces a valid Instagram frame rate only when needed', () => {
    expect(chooseTargetFps(29.97)).toBeNull();
    expect(chooseTargetFps(120)).toBe(30);
    expect(chooseTargetFps(15)).toBe(30);
    expect(chooseTargetFps(null)).toBe(30);
  });
});

describe('buildFfmpegArgs', () => {
  const cfg = testConfig();

  it('outputs H.264/AAC MP4 with faststart, no edit lists and stripped metadata', () => {
    const args = buildFfmpegArgs({
      inputPath: '/in.mp4',
      outputPath: '/out.mp4',
      probe: probe(),
      video: cfg.video,
      watermark: cfg.watermark,
      textFile: '/w.txt',
    });
    const s = args.join(' ');
    expect(s).toContain('-c:v libx264');
    expect(s).toContain('-pix_fmt yuv420p');
    expect(s).toContain('-c:a aac');
    expect(s).toContain('-ar 48000');
    expect(s).toContain('-movflags +faststart');
    expect(s).toContain('-use_editlist 0');
    expect(s).toContain('-map_metadata -1');
    expect(s).toContain('-map 0:a:0');
    expect(args.at(-1)).toBe('/out.mp4');
    expect(args[args.indexOf('-t') + 1]).toBe(String(cfg.video.maxDurationSec));
  });

  it('adds a silent AAC track when the source has no audio', () => {
    const args = buildFfmpegArgs({
      inputPath: '/in.mp4',
      outputPath: '/out.mp4',
      probe: probe({ audio: null }),
      video: cfg.video,
      watermark: cfg.watermark,
      textFile: null,
    });
    expect(args.join(' ')).toContain('anullsrc=channel_layout=stereo:sample_rate=48000');
    expect(args).toContain('-shortest');
    expect(args.join(' ')).toContain('-map 1:a:0');
  });

  it('omits audio entirely when silent audio is disabled and the source has none', () => {
    const c = testConfig({ VIDEO_ADD_SILENT_AUDIO: 'false' });
    const args = buildFfmpegArgs({
      inputPath: '/in.mp4',
      outputPath: '/out.mp4',
      probe: probe({ audio: null }),
      video: c.video,
      watermark: c.watermark,
      textFile: null,
    });
    expect(args).toContain('-an');
  });

  it('adds the logo as a second input', () => {
    const c = testConfig({ WATERMARK_LOGO_PATH: '/assets/logo.png' });
    const args = buildFfmpegArgs({
      inputPath: '/in.mp4',
      outputPath: '/out.mp4',
      probe: probe(),
      video: c.video,
      watermark: c.watermark,
      textFile: null,
    });
    expect(args.slice(0, 12)).toEqual(
      expect.arrayContaining(['-i', '/in.mp4', '-i', '/assets/logo.png']),
    );
  });

  it('never contains unescaped user text in the arguments', () => {
    const c = testConfig({ WATERMARK_TEXT: "@me'; rm -rf / #" });
    const args = buildFfmpegArgs({
      inputPath: '/in.mp4',
      outputPath: '/out.mp4',
      probe: probe(),
      video: c.video,
      watermark: c.watermark,
      textFile: '/job/watermark.txt',
    });
    expect(args.join(' ')).not.toContain('rm -rf');
  });

  it('builds thumbnail args', () => {
    expect(buildThumbnailArgs('/v.mp4', '/t.jpg', 1)).toEqual(
      expect.arrayContaining(['-ss', '1.00', '-frames:v', '1', '/t.jpg']),
    );
  });
});

describe('parseProbeOutput', () => {
  it('reads streams, rotation and frame rate', () => {
    const p = parseProbeOutput(
      JSON.stringify({
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1920,
            height: 1080,
            avg_frame_rate: '30000/1001',
            side_data_list: [{ rotation: -90 }],
          },
          { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2 },
        ],
        format: { format_name: 'mov,mp4', duration: '10.5', size: '12345' },
      }),
    );
    expect(p.video).toMatchObject({
      displayWidth: 1080,
      displayHeight: 1920,
      rotation: 270,
      fps: 29.97,
    });
    expect(p.audio?.codec).toBe('aac');
    expect(p.durationSec).toBe(10.5);
  });
});
