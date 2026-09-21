/**
 * Instagram URL and identifier helpers. Only *parsing* happens here — nothing is fetched.
 */

export const INSTAGRAM_PAGE_HOSTS = ['instagram.com', 'www.instagram.com', 'm.instagram.com'];

const SHORTCODE_RE = /^[A-Za-z0-9_-]{5,40}$/;
const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/;
const SHORTCODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const MEDIA_KINDS = new Set(['reel', 'reels', 'p', 'tv']);

export interface InstagramPermalink {
  shortcode: string;
  kind: 'reel' | 'p' | 'tv';
  /** Present in newer share URLs (instagram.com/<user>/reel/<code>/). A hint only — not proof of ownership. */
  usernameHint?: string;
  canonicalUrl: string;
}

export function isValidShortcode(s: string): boolean {
  return SHORTCODE_RE.test(s);
}

export function canonicalReelUrl(shortcode: string): string {
  if (!isValidShortcode(shortcode)) throw new Error('Invalid shortcode');
  return `https://www.instagram.com/reel/${shortcode}/`;
}

/** Parse an instagram.com post/reel URL. Returns null for anything else (profiles, stories, other hosts). */
export function parseInstagramPermalink(raw: string): InstagramPermalink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!INSTAGRAM_PAGE_HOSTS.includes(host)) return null;

  const parts = u.pathname.split('/').filter(Boolean);
  let usernameHint: string | undefined;
  let kind: string | undefined;
  let code: string | undefined;
  if (parts.length >= 2 && MEDIA_KINDS.has(parts[0]!)) {
    kind = parts[0];
    code = parts[1];
  } else if (parts.length >= 3 && MEDIA_KINDS.has(parts[1]!) && USERNAME_RE.test(parts[0]!)) {
    usernameHint = parts[0]!.toLowerCase();
    kind = parts[1];
    code = parts[2];
  }
  if (!kind || !code || !isValidShortcode(code)) return null;
  const normalizedKind = kind === 'reels' ? 'reel' : (kind as 'reel' | 'p' | 'tv');
  return {
    shortcode: code,
    kind: normalizedKind,
    ...(usernameHint ? { usernameHint } : {}),
    canonicalUrl:
      normalizedKind === 'reel'
        ? canonicalReelUrl(code)
        : `https://www.instagram.com/${normalizedKind}/${code}/`,
  };
}

/** First Instagram post/reel URL found in free text (e.g. a pasted link in a DM). */
export function findInstagramPermalinkInText(text: string): InstagramPermalink | null {
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  for (const m of matches) {
    const parsed = parseInstagramPermalink(m.replace(/[),.!?]+$/, ''));
    if (parsed) return parsed;
  }
  return null;
}

/** Instagram media pk → shortcode (same algorithm as Instaloader's Post.mediaid_to_shortcode). */
export function mediaIdToShortcode(mediaId: string | bigint): string {
  let n = typeof mediaId === 'bigint' ? mediaId : BigInt(mediaId);
  if (n <= 0n) throw new Error('mediaId must be positive');
  let out = '';
  while (n > 0n) {
    out = SHORTCODE_ALPHABET[Number(n % 64n)]! + out;
    n /= 64n;
  }
  return out;
}

export function shortcodeToMediaId(shortcode: string): bigint {
  if (!isValidShortcode(shortcode)) throw new Error('Invalid shortcode');
  let n = 0n;
  for (const ch of shortcode) {
    const idx = SHORTCODE_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid shortcode');
    n = n * 64n + BigInt(idx);
  }
  return n;
}

/**
 * Meta does not document what `reel_video_id` in an `ig_reel` webhook is. Only IDs that
 * look like modern Instagram media pks (19+ digits, ≥ 2e18, i.e. created after ~2019)
 * are converted to a shortcode; Graph-style IDs (17–18 digits) are not, because the
 * conversion would point to an unrelated post. Callers must still treat the result as
 * a best-effort hint and cross-check ownership.
 */
export function shortcodeFromReelVideoId(reelVideoId: string | undefined | null): string | null {
  if (!reelVideoId || !/^\d{19,20}$/.test(reelVideoId)) return null;
  const n = BigInt(reelVideoId);
  if (n < 2_000_000_000_000_000_000n) return null;
  return mediaIdToShortcode(n);
}
