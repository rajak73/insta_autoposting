import { describe, expect, it } from 'vitest';
import { parseWebhookPayload } from '../../src/services/instagram/webhookParser.js';
import { matchSignature } from '../../src/middleware/webhookSignature.js';
import { sanitizeForLog } from '../../src/utils/redact.js';
import { TEST_APP_SECRET } from '../helpers/config.js';
import { fixture, sign } from '../helpers/webhooks.js';

describe('parseWebhookPayload', () => {
  it('parses an ig_reel share (url, title, reel_video_id)', () => {
    const { events, unknown } = parseWebhookPayload(fixture('ig_reel'));
    expect(unknown).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'reel_share',
      attachmentType: 'ig_reel',
      senderId: '1234567890123456',
      recipientId: '17841400000000001',
      reelId: '18012345678901234',
      title: 'Original caption from the creator #reels',
      permalink: null,
    });
    expect((events[0] as { url: string }).url).toContain('lookaside.fbsbx.com');
  });

  it('parses a "reel" attachment that only carries a url (documented minimum)', () => {
    const [ev] = parseWebhookPayload(fixture('reel_url_only')).events;
    expect(ev).toMatchObject({
      kind: 'reel_share',
      attachmentType: 'reel',
      reelId: null,
      title: null,
    });
  });

  it('parses a video attachment (original MP4 sent by the user)', () => {
    const [ev] = parseWebhookPayload(fixture('video_attachment')).events;
    expect(ev).toMatchObject({ kind: 'video', mid: 'mid.video-attachment-0001' });
  });

  it('parses text messages and pasted Reel links', () => {
    expect(parseWebhookPayload(fixture('text_command')).events[0]).toMatchObject({
      kind: 'text',
      text: 'post 4821',
    });
    expect(parseWebhookPayload(fixture('text_permalink')).events[0]).toMatchObject({
      kind: 'reel_share',
      attachmentType: 'text_link',
      url: 'https://www.instagram.com/reel/CtYF7Tqr7Ju/',
      permalink: { shortcode: 'CtYF7Tqr7Ju' },
    });
  });

  it('ignores echoes of our own messages', () => {
    expect(parseWebhookPayload(fixture('echo')).events[0]).toMatchObject({
      kind: 'ignored',
      reason: 'echo',
    });
  });

  it('flags unsupported attachment types', () => {
    expect(parseWebhookPayload(fixture('story_mention')).events[0]).toMatchObject({
      kind: 'unsupported',
      attachmentTypes: ['story_mention'],
    });
  });

  it('accepts the dashboard "Test" changes[] shape', () => {
    const { events } = parseWebhookPayload(fixture('dashboard_test_changes'));
    expect(events[0]).toMatchObject({ kind: 'text', mid: 'random_mid', text: 'random_text' });
  });

  it('handles batches with reactions, reads, deletions and unknown event types', () => {
    const { events, unknown } = parseWebhookPayload(fixture('batched_and_misc'));
    expect(events.map((e) => (e.kind === 'ignored' ? `ignored:${e.reason}` : e.kind))).toEqual([
      'text',
      'ignored:deleted',
      'ignored:reaction',
      'ignored:read',
      'text',
    ]);
    expect(unknown).toHaveLength(1);
    // unknown payloads are logged sanitized: no token leaks
    expect(JSON.stringify(sanitizeForLog(unknown))).not.toContain('IGAAleakedtoken');
  });

  it.each([
    null,
    'x',
    42,
    [],
    { object: 'page', entry: [] },
    { object: 'instagram', entry: 'nope' },
  ])('never throws on malformed payload %j', (body) => {
    expect(() => parseWebhookPayload(body)).not.toThrow();
    expect(parseWebhookPayload(body).events).toEqual([]);
  });

  it('rejects non-numeric sender ids and non-https media urls', () => {
    const bad = fixture('ig_reel') as any;
    bad.entry[0].messaging[0].sender.id = '../../etc';
    expect(parseWebhookPayload(bad).events).toEqual([]);
    const http = fixture('video_attachment') as any;
    http.entry[0].messaging[0].message.attachments[0].payload.url = 'http://evil.example/v.mp4';
    expect(parseWebhookPayload(http).events[0]).toMatchObject({ kind: 'unsupported' });
  });
});

describe('X-Hub-Signature-256 validation', () => {
  const raw = Buffer.from(JSON.stringify(fixture('ig_reel')));

  it('accepts a correct signature', () => {
    expect(matchSignature(raw, sign(raw.toString()), [TEST_APP_SECRET])).toBe(0);
  });

  it('accepts the second configured secret (Instagram app secret)', () => {
    expect(
      matchSignature(raw, sign(raw.toString(), 'instagram-app-secret-xyz'), [
        TEST_APP_SECRET,
        'instagram-app-secret-xyz',
      ]),
    ).toBe(1);
  });

  it.each([
    ['missing header', undefined],
    ['wrong prefix', `sha1=${'a'.repeat(40)}`],
    ['not hex', 'sha256=zzzz'],
    ['wrong secret', sign(raw.toString(), 'another-secret-entirely')],
  ])('rejects %s', (_name, header) => {
    expect(matchSignature(raw, header, [TEST_APP_SECRET])).toBe(-1);
  });

  it('rejects a body modified after signing', () => {
    const header = sign(raw.toString());
    const tampered = Buffer.from(raw.toString().replace('ig_reel', 'reel'));
    expect(matchSignature(tampered, header, [TEST_APP_SECRET])).toBe(-1);
  });
});
