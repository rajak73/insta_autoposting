import { describe, expect, it } from 'vitest';
import {
  findInstagramPermalinkInText,
  mediaIdToShortcode,
  parseInstagramPermalink,
  shortcodeFromReelVideoId,
  shortcodeToMediaId,
} from '../../src/utils/instagramUrls.js';

describe('parseInstagramPermalink', () => {
  it.each([
    ['https://www.instagram.com/reel/CtYF7Tqr7Ju/', 'CtYF7Tqr7Ju', 'reel'],
    ['https://instagram.com/reels/CtYF7Tqr7Ju?igsh=abc', 'CtYF7Tqr7Ju', 'reel'],
    ['https://www.instagram.com/p/BQ0eAlwhDrw/', 'BQ0eAlwhDrw', 'p'],
    ['https://m.instagram.com/tv/CtYF7Tqr7Ju', 'CtYF7Tqr7Ju', 'tv'],
  ])('parses %s', (url, shortcode, kind) => {
    const p = parseInstagramPermalink(url);
    expect(p?.shortcode).toBe(shortcode);
    expect(p?.kind).toBe(kind);
  });

  it('extracts a username hint from newer share URLs, lower-cased', () => {
    const p = parseInstagramPermalink('https://www.instagram.com/Some.User/reel/CtYF7Tqr7Ju/');
    expect(p?.usernameHint).toBe('some.user');
    expect(p?.canonicalUrl).toBe('https://www.instagram.com/reel/CtYF7Tqr7Ju/');
  });

  it.each([
    'https://evil.com/reel/CtYF7Tqr7Ju/',
    'https://www.instagram.com.evil.com/reel/CtYF7Tqr7Ju/',
    'https://user:pass@www.instagram.com/reel/CtYF7Tqr7Ju/',
    'https://www.instagram.com/someuser/',
    'https://www.instagram.com/stories/someuser/123/',
    'https://www.instagram.com/reel/bad$code/',
    'javascript:alert(1)',
    'not a url',
  ])('rejects %s', (url) => {
    expect(parseInstagramPermalink(url)).toBeNull();
  });

  it('finds a permalink inside a DM text', () => {
    const p = findInstagramPermalinkInText(
      'look at this https://www.instagram.com/reel/CtYF7Tqr7Ju/?igsh=x!',
    );
    expect(p?.shortcode).toBe('CtYF7Tqr7Ju');
  });
});

describe('shortcode ↔ media id', () => {
  // Reference values produced by Instaloader 4.15.3 (Post.mediaid_to_shortcode / shortcode_to_mediaid).
  it('matches Instaloader', () => {
    expect(mediaIdToShortcode('3123456789012345678')).toBe('CtYv2acXPNO');
    expect(shortcodeToMediaId('CtYF7Tqr7Ju')).toBe(3123272407380374126n);
    expect(mediaIdToShortcode(shortcodeToMediaId('BQ0eAlwhDrw'))).toBe('BQ0eAlwhDrw');
  });

  it('only derives shortcodes from modern media pks, never from Graph-style ids', () => {
    expect(shortcodeFromReelVideoId('3123456789012345678')).toBe('CtYv2acXPNO');
    expect(shortcodeFromReelVideoId('18012345678901234')).toBeNull(); // 17 digits
    expect(shortcodeFromReelVideoId('1234567890123456789')).toBeNull(); // < 2e18
    expect(shortcodeFromReelVideoId(undefined)).toBeNull();
    expect(shortcodeFromReelVideoId('abc')).toBeNull();
  });
});
