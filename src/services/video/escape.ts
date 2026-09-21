/**
 * FFmpeg filtergraph escaping (see "Notes on filtergraph escaping" in the FFmpeg docs).
 *
 * A value embedded in a filtergraph passes through two parsers:
 *   1. the filter option parser — `\`, `'` and `:` are special;
 *   2. the filtergraph parser  — `\`, `'`, `[`, `]`, `,` and `;` are special.
 * We escape for (1) first, then escape the result for (2).
 */
export function escapeOptionValue(value: string): string {
  return value.replace(/[\\':]/g, (c) => `\\${c}`);
}

export function escapeGraphValue(value: string): string {
  return value.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/** Escape an arbitrary string (e.g. a font path) for use as a filter option value. */
export function escapeFilterArg(value: string): string {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('Control characters are not allowed');
  return escapeGraphValue(escapeOptionValue(value));
}

/**
 * Normalise watermark text before it is written to the drawtext `textfile`. The text is
 * never interpolated into the filtergraph at all (and drawtext runs with expansion=none),
 * so FFmpeg cannot interpret any part of it — this only strips control characters.
 */
export function sanitizeWatermarkText(text: string, maxLength = 60): string {
  return (
    text
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLength)
  );
}
