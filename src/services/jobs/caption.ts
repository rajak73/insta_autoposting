/** Instagram caption limits (IG Media reference). */
export const CAPTION_LIMITS = { maxChars: 2200, maxHashtags: 30, maxMentions: 20 } as const;

export interface CaptionVars {
  original_caption: string | null | undefined;
  source_username: string | null | undefined;
  watermark_text: string | null | undefined;
}

const PLACEHOLDER = /\{(original_caption|source_username|watermark_text)\}/g;

/**
 * Render the caption template. Missing values are never invented: a line whose only
 * content was a missing placeholder is dropped, and `Source: @{source_username}` lines
 * disappear if the source is unknown.
 */
export function renderCaption(template: string, vars: CaptionVars): string {
  const lines = template.split('\n').flatMap((line) => {
    const used = [...line.matchAll(PLACEHOLDER)].map((m) => m[1] as keyof CaptionVars);
    if (used.length === 0) return [line];
    if (used.some((k) => !vars[k]?.trim())) {
      // Drop lines that depend on missing data (e.g. no original caption available).
      return [];
    }
    return [line.replace(PLACEHOLDER, (_m, k: keyof CaptionVars) => vars[k]!.trim())];
  });
  const text = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return fitCaption(text);
}

/** Truncate to Instagram's 2200-character limit without cutting a grapheme. */
export function fitCaption(text: string): string {
  if ([...text].length <= CAPTION_LIMITS.maxChars) return text;
  const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let out = '';
  for (const { segment } of seg.segment(text)) {
    if ([...out].length + [...segment].length > CAPTION_LIMITS.maxChars - 1) break;
    out += segment;
  }
  return `${out.trimEnd()}…`;
}

/** Problems that would make Instagram reject the caption. Empty array = OK. */
export function validateCaption(caption: string): string[] {
  const problems: string[] = [];
  if ([...caption].length > CAPTION_LIMITS.maxChars)
    problems.push(`longer than ${CAPTION_LIMITS.maxChars} characters`);
  const hashtags = caption.match(/(^|\s)#[\p{L}\p{N}_]+/gu)?.length ?? 0;
  if (hashtags > CAPTION_LIMITS.maxHashtags)
    problems.push(`more than ${CAPTION_LIMITS.maxHashtags} hashtags`);
  const mentions = caption.match(/(^|\s)@[A-Za-z0-9._]+/g)?.length ?? 0;
  if (mentions > CAPTION_LIMITS.maxMentions)
    problems.push(`more than ${CAPTION_LIMITS.maxMentions} @mentions`);
  return problems;
}
