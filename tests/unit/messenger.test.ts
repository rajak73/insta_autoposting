import { describe, expect, it } from 'vitest';
import { GraphClient } from '../../src/services/instagram/graphClient.js';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import {
  chunkMessage,
  InstagramMessenger,
  LoggingMessenger,
  MAX_DM_BYTES,
} from '../../src/services/instagram/messenger.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { jsonResponse } from '../helpers/fakes.js';
import { fakeGraph } from '../helpers/fakeGraph.js';

const IG = '17841400000000001';

describe('chunkMessage', () => {
  it('keeps short messages intact', () => {
    expect(chunkMessage('hello\nworld')).toEqual(['hello\nworld']);
  });

  it('splits on line boundaries within the 1000-byte limit', () => {
    const line = 'a'.repeat(400);
    const chunks = chunkMessage([line, line, line].join('\n'));
    expect(chunks).toHaveLength(2);
    for (const c of chunks) expect(Buffer.byteLength(c)).toBeLessThanOrEqual(MAX_DM_BYTES);
  });

  it('measures bytes, not characters, and never splits emoji', () => {
    const emoji = '👩‍👩‍👧‍👦'; // 25 bytes, 1 grapheme
    const chunks = chunkMessage(emoji.repeat(100));
    for (const c of chunks) {
      expect(Buffer.byteLength(c)).toBeLessThanOrEqual(MAX_DM_BYTES);
      expect(c.length % emoji.length).toBe(0);
    }
    expect(chunks.join('')).toBe(emoji.repeat(100));
  });
});

describe('InstagramMessenger', () => {
  it('posts to /<IG_ID>/messages with a Bearer token and the documented body', async () => {
    const g = fakeGraph({
      [`POST ${IG}/messages`]: () => jsonResponse({ recipient_id: '1', message_id: 'm1' }),
    });
    const graph = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v24.0',
      token: async () => 'tok-abcdefghijklmnopqrstu',
      logger: createSilentLogger(),
      fetchImpl: g.fetchImpl,
    });
    const res = await new InstagramMessenger(graph, IG, createSilentLogger()).sendText(
      '1234',
      'hi',
    );
    expect(res).toEqual({ status: 'sent', messageIds: ['m1'] });
    expect(g.calls[0]).toMatchObject({
      method: 'POST',
      path: `${IG}/messages`,
      body: { recipient: { id: '1234' }, message: { text: 'hi' } },
      authorization: 'Bearer tok-abcdefghijklmnopqrstu',
    });
  });

  it('adds quick replies to the last chunk only, with the command as title and payload', async () => {
    const g = fakeGraph({ [`POST ${IG}/messages`]: () => jsonResponse({ message_id: 'm' }) });
    const graph = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v24.0',
      token: async () => 't'.repeat(30),
      logger: createSilentLogger(),
      fetchImpl: g.fetchImpl,
    });
    const long = `${'a'.repeat(600)}\n${'b'.repeat(600)}`;
    await new InstagramMessenger(graph, IG, createSilentLogger()).sendText('1234', long, [
      'POST 4821',
      'CANCEL 4821',
    ]);
    const sent = g.calls.map((c) => (c.body as { message: Record<string, unknown> }).message);
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toHaveProperty('quick_replies');
    expect(sent[1]?.quick_replies).toEqual([
      { content_type: 'text', title: 'POST 4821', payload: 'POST 4821' },
      { content_type: 'text', title: 'CANCEL 4821', payload: 'CANCEL 4821' },
    ]);
  });

  it('surfaces send failures instead of pretending delivery', async () => {
    const g = fakeGraph({
      [`POST ${IG}/messages`]: () =>
        jsonResponse(
          { error: { message: 'outside window', code: 10, error_subcode: 2534022 } },
          400,
        ),
    });
    const graph = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v24.0',
      token: async () => 't'.repeat(30),
      logger: createSilentLogger(),
      fetchImpl: g.fetchImpl,
    });
    await expect(
      new InstagramMessenger(graph, IG, createSilentLogger()).sendText('1234', 'hi'),
    ).rejects.toMatchObject({ code: 'GRAPH_API_ERROR' });
  });
});

describe('LoggingMessenger (DM_DRY_RUN)', () => {
  it('reports skipped delivery and never logs presigned URL credentials', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const m = new LoggingMessenger(pino(sink));
    const res = await m.sendText(
      '1',
      'Preview:\nhttps://acct.r2.cloudflarestorage.com/b/k.mp4?X-Amz-Credential=AKIA123&X-Amz-Signature=deadbeef',
    );
    expect(res.status).toBe('skipped_dry_run');
    const log = lines.join('');
    expect(log).toContain('r2.cloudflarestorage.com/b/k.mp4');
    expect(log).not.toContain('deadbeef');
    expect(log).not.toContain('AKIA123');
  });
});
