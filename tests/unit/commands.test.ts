import { describe, expect, it } from 'vitest';
import { renderCaption, validateCaption } from '../../src/services/jobs/caption.js';
import { parseCommand } from '../../src/services/jobs/commandParser.js';
import { DEFAULT_CAPTION_TEMPLATE } from '../../src/config/env.js';
import { Messages } from '../../src/services/instagram/messages.js';

describe('parseCommand', () => {
  it.each([
    ['POST 4821', { type: 'POST', code: '4821' }],
    ['post 4821', { type: 'POST', code: '4821' }],
    ['  Post #4821 ', { type: 'POST', code: '4821' }],
    ['CANCEL 0042', { type: 'CANCEL', code: '0042' }],
    ['status 4821', { type: 'STATUS', code: '4821' }],
    ['ＰＯＳＴ ４８２１', { type: 'POST', code: '4821' }], // full-width input from mobile keyboards
    [
      'caption 4821 New text\nline 2',
      { type: 'CAPTION', code: '4821', caption: 'New text\nline 2' },
    ],
    ['SOURCE 4821 @Some.User', { type: 'SOURCE', code: '4821', username: 'some.user' }],
    ['help', { type: 'HELP' }],
    ['POST', { type: 'MALFORMED', verb: 'POST' }],
    ['post it now', { type: 'MALFORMED', verb: 'POST' }],
  ])('%j → %j', (text, expected) => {
    expect(parseCommand(text)).toEqual(expected);
  });

  it.each(['hello', 'postpone 4821', 'POST 12', 'POST 4821 and 5555', ''])('ignores %j', (text) => {
    const c = parseCommand(text);
    expect(c === null || c.type === 'MALFORMED').toBe(true);
  });
});

describe('renderCaption', () => {
  it('fills the template', () => {
    expect(
      renderCaption(DEFAULT_CAPTION_TEMPLATE, {
        original_caption: 'Hello world',
        source_username: 'creator',
        watermark_text: '@me',
      }),
    ).toBe('Hello world\n\nSource: @creator\n@me');
  });

  it('never invents a missing original caption', () => {
    expect(
      renderCaption(DEFAULT_CAPTION_TEMPLATE, {
        original_caption: null,
        source_username: 'creator',
        watermark_text: '@me',
      }),
    ).toBe('Source: @creator\n@me');
    expect(
      renderCaption(DEFAULT_CAPTION_TEMPLATE, {
        original_caption: '  ',
        source_username: null,
        watermark_text: '',
      }),
    ).toBe('');
  });

  it('truncates to 2200 characters', () => {
    const out = renderCaption('{original_caption}', {
      original_caption: '🎉'.repeat(3000),
      source_username: 'a',
      watermark_text: '',
    });
    expect([...out].length).toBeLessThanOrEqual(2200);
    expect(out.endsWith('…')).toBe(true);
  });

  it('validates Instagram caption limits', () => {
    expect(validateCaption('fine #one @two')).toEqual([]);
    expect(validateCaption(Array.from({ length: 31 }, (_, i) => `#t${i}`).join(' '))).toEqual([
      'more than 30 hashtags',
    ]);
    expect(validateCaption(Array.from({ length: 21 }, (_, i) => `@u${i}`).join(' '))).toEqual([
      'more than 20 @mentions',
    ]);
  });
});

describe('DM templates', () => {
  it('matches the specified preview format', () => {
    const text = Messages.previewReady({
      source: 'sourceusername',
      caption: '<caption>',
      code: '4821',
      previewUrl: 'https://example/preview.mp4',
      expiresMinutes: 60,
      dryRun: false,
    });
    expect(text).toMatch(/^Preview ready ✅\n\nSource: @sourceusername\nCaption:\n<caption>\n/);
    expect(text).toContain('Publish: POST 4821\nCancel: CANCEL 4821');
  });

  it('uses the exact texts from the specification', () => {
    expect(Messages.received()).toBe('Reel received. I am preparing the preview.');
    expect(Messages.published('https://www.instagram.com/reel/x/')).toBe(
      'Published successfully ✅\nhttps://www.instagram.com/reel/x/',
    );
    expect(Messages.downloadFailed('4821')).toMatch(
      /^I could not obtain the authorized video file from this Reel link\. Please send the original MP4 file\./,
    );
  });
});
