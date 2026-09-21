import type { FitMode, WatermarkPosition } from '../../config/env.js';
import { escapeFilterArg } from './escape.js';

/**
 * Reels UI covers the top ~12% (header), the bottom ~22% (caption, audio) and the right
 * edge (action buttons). Watermarks are placed inside this safe area.
 */
export const SAFE_AREA = { top: 0.12, bottom: 0.22, side: 0.06, rightButtons: 0.16 } as const;

export interface FilterGraphOptions {
  width: number;
  height: number;
  fitMode: FitMode;
  padColor: string;
  brightness: number;
  saturation: number;
  contrast: number;
  /** Frame rate to force, or null to keep the source rate. */
  targetFps: number | null;
  text?: {
    textFile: string;
    fontFile?: string | undefined;
    fontSize: number;
    opacity: number;
    position: WatermarkPosition;
  } | null;
  logo?: {
    inputIndex: number;
    widthRatio: number;
    opacity: number;
    position: WatermarkPosition;
  } | null;
}

export interface FilterGraph {
  filterComplex: string;
  videoOutLabel: string;
}

function round(n: number): number {
  return Math.round(n);
}

function fmt(n: number): string {
  return Number(n.toFixed(4)).toString();
}

interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function margins(width: number, height: number, position: WatermarkPosition): Margins {
  const side = round(width * SAFE_AREA.side);
  return {
    left: side,
    // Lower right corner is where the like/comment/share buttons live.
    right: position === 'bottom-right' ? round(width * SAFE_AREA.rightButtons) : side,
    top: round(height * SAFE_AREA.top),
    bottom: round(height * SAFE_AREA.bottom),
  };
}

/**
 * x/y expressions for an element of size (ew, eh) given as FFmpeg variable names.
 * `offsetY` pushes the element away from its anchored edge (used to stack logo + text).
 */
export function positionExpr(
  position: WatermarkPosition,
  m: Margins,
  vars: { W: string; H: string; w: string; h: string },
  offsetY = 0,
): { x: string; y: string } {
  const [v, hz] =
    position === 'center' ? ['center', 'center'] : (position.split('-') as [string, string]);
  const x =
    hz === 'left'
      ? `${m.left}`
      : hz === 'right'
        ? `${vars.W}-${vars.w}-${m.right}`
        : `(${vars.W}-${vars.w})/2`;
  const y =
    v === 'top'
      ? `${m.top + offsetY}`
      : v === 'bottom'
        ? `${vars.H}-${vars.h}-${m.bottom + offsetY}`
        : `(${vars.H}-${vars.h})/2-${offsetY}`;
  return { x, y };
}

/**
 * Build the -filter_complex graph:
 *   scale (no stretching) → subtle eq colour tweak → pad/crop to 9:16 → [fps] →
 *   [logo overlay] → [text watermark] → yuv420p
 * The colour adjustment is applied before padding so letterbox bars stay pure.
 * Nothing here alters faces or content beyond a global, uniform colour tweak.
 */
export function buildFilterGraph(o: FilterGraphOptions): FilterGraph {
  const W = o.width;
  const H = o.height;
  const chains: string[] = [];

  const fit =
    o.fitMode === 'crop'
      ? [`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${W}:${H}`]
      : [
          `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos`,
          // keep even dimensions for yuv420p before padding
          `scale=trunc(iw/2)*2:trunc(ih/2)*2`,
        ];
  const eq = `eq=brightness=${fmt(o.brightness)}:saturation=${fmt(o.saturation)}:contrast=${fmt(o.contrast)}`;
  const base = [...fit, eq];
  if (o.fitMode === 'pad') base.push(`pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${o.padColor}`);
  base.push('setsar=1');
  if (o.targetFps) base.push(`fps=${fmt(o.targetFps)}`);
  chains.push(`[0:v]${base.join(',')}[base]`);

  let current = '[base]';
  const textBlock = o.text ? round(o.text.fontSize * 1.3) + 12 : 0;

  if (o.logo) {
    const logoW = round((W * o.logo.widthRatio) / 2) * 2;
    chains.push(
      `[${o.logo.inputIndex}:v]format=rgba,scale=${logoW}:-1:flags=lanczos,colorchannelmixer=aa=${fmt(o.logo.opacity)}[logo]`,
    );
    // When text shares the anchor, stack the logo on the inner side of the text.
    const offset = o.text && o.text.position === o.logo.position ? textBlock : 0;
    const p = positionExpr(
      o.logo.position,
      margins(W, H, o.logo.position),
      { W: 'W', H: 'H', w: 'w', h: 'h' },
      offset,
    );
    chains.push(
      `${current}[logo]overlay=x=${p.x}:y=${p.y}:format=auto:eof_action=repeat[withlogo]`,
    );
    current = '[withlogo]';
  }

  if (o.text) {
    const p = positionExpr(o.text.position, margins(W, H, o.text.position), {
      W: 'w',
      H: 'h',
      w: 'text_w',
      h: 'text_h',
    });
    const font = o.text.fontFile ? `fontfile=${escapeFilterArg(o.text.fontFile)}` : 'font=Sans';
    const draw = [
      `drawtext=textfile=${escapeFilterArg(o.text.textFile)}`,
      font,
      'expansion=none',
      `fontsize=${o.text.fontSize}`,
      `fontcolor=white@${fmt(o.text.opacity)}`,
      `shadowcolor=black@${fmt(Math.min(0.7, o.text.opacity))}`,
      'shadowx=2',
      'shadowy=2',
      `x=${p.x}`,
      `y=${p.y}`,
    ].join(':');
    chains.push(`${current}${draw}[withtext]`);
    current = '[withtext]';
  }

  chains.push(`${current}format=yuv420p[vout]`);
  return { filterComplex: chains.join(';'), videoOutLabel: '[vout]' };
}

/** Instagram accepts 23–60 fps. Keep the source rate when valid, otherwise force 30. */
export function chooseTargetFps(sourceFps: number | null): number | null {
  if (sourceFps === null) return 30;
  if (sourceFps < 23 || sourceFps > 60) return 30;
  return null;
}
