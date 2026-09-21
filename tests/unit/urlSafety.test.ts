import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { downloadToFile } from '../../src/utils/httpDownload.js';
import {
  assertSafeFetchUrl,
  DEFAULT_MEDIA_HOST_SUFFIXES,
  hostMatches,
  isPrivateAddress,
} from '../../src/utils/urlSafety.js';
import { fakeFetch, publicResolver, redirectResponse, videoResponse } from '../helpers/fakes.js';

const HOSTS = DEFAULT_MEDIA_HOST_SUFFIXES;

describe('SSRF protection', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '192.168.1.1',
    '172.16.0.5',
    '169.254.169.254',
    '100.64.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0.0.0.0',
  ])('flags %s as private', (ip) => expect(isPrivateAddress(ip)).toBe(true));

  it.each([
    '157.240.22.63',
    '31.13.64.1',
    '::ffff:157.240.22.63',
    '2a03:2880:f12f:83:face:b00c:0:25de',
  ])('allows public %s', (ip) => expect(isPrivateAddress(ip)).toBe(false));

  it('matches host suffixes exactly on label boundaries', () => {
    expect(hostMatches('scontent-lhr8-1.cdninstagram.com', HOSTS)).toBe(true);
    expect(hostMatches('lookaside.fbsbx.com', HOSTS)).toBe(true);
    expect(hostMatches('evilcdninstagram.com', HOSTS)).toBe(false);
    expect(hostMatches('cdninstagram.com.evil.net', HOSTS)).toBe(false);
  });

  it.each([
    ['http://scontent.cdninstagram.com/v.mp4', /https/],
    ['https://user:pw@scontent.cdninstagram.com/v.mp4', /credentials/],
    ['https://scontent.cdninstagram.com:8443/v.mp4', /port/],
    ['https://157.240.22.63/v.mp4', /IP-literal/],
    ['https://example.com/v.mp4', /not an allowed/],
    ['https://metadata.google.internal/v.mp4', /not an allowed/],
  ])('rejects %s', async (url, msg) => {
    await expect(assertSafeFetchUrl(url, HOSTS, publicResolver)).rejects.toThrow(msg);
  });

  it('rejects an allowlisted host that resolves to a private address (DNS rebinding)', async () => {
    await expect(
      assertSafeFetchUrl('https://x.fbcdn.net/v.mp4', HOSTS, async () => ['10.0.0.8']),
    ).rejects.toThrow(/non-public/);
  });
});

describe('downloadToFile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-test-'));
  let n = 0;
  const dest = () => path.join(dir, `f${n++}.mp4`);

  it('streams an allowed URL to disk', async () => {
    const f = fakeFetch({ 'https://x.cdninstagram.com/': () => videoResponse('0123456789') });
    const out = dest();
    const res = await downloadToFile('https://x.cdninstagram.com/a.mp4', out, {
      maxBytes: 100,
      timeoutMs: 15_000,
      allowedHostSuffixes: HOSTS,
      fetchImpl: f,
      resolver: publicResolver,
    });
    expect(res.bytes).toBe(10);
    expect(fs.readFileSync(out, 'utf8')).toBe('0123456789');
  });

  it('re-validates redirects and refuses to follow to a non-allowlisted host', async () => {
    const f = fakeFetch({
      'https://x.cdninstagram.com/': () =>
        redirectResponse('https://169.254.169.254/latest/meta-data'),
    });
    const out = dest();
    await expect(
      downloadToFile('https://x.cdninstagram.com/a.mp4', out, {
        maxBytes: 100,
        timeoutMs: 15_000,
        allowedHostSuffixes: HOSTS,
        fetchImpl: f,
        resolver: publicResolver,
      }),
    ).rejects.toThrow(/IP-literal|not an allowed/);
    expect(f.calls).toHaveLength(1);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('enforces the size limit via Content-Length and while streaming', async () => {
    const big = Buffer.alloc(500, 1);
    const declared = fakeFetch({ 'https://x.fbcdn.net/': () => videoResponse(big) });
    await expect(
      downloadToFile('https://x.fbcdn.net/a.mp4', dest(), {
        maxBytes: 100,
        timeoutMs: 15_000,
        allowedHostSuffixes: HOSTS,
        fetchImpl: declared,
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });

    const undeclared = fakeFetch({
      'https://x.fbcdn.net/': () =>
        new Response(new Uint8Array(big), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
    });
    const out = dest();
    await expect(
      downloadToFile('https://x.fbcdn.net/a.mp4', out, {
        maxBytes: 100,
        timeoutMs: 15_000,
        allowedHostSuffixes: HOSTS,
        fetchImpl: undeclared,
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(fs.existsSync(out)).toBe(false); // partial file removed
  });

  it('rejects non-video content types (e.g. an HTML login page)', async () => {
    const f = fakeFetch({
      'https://x.fbcdn.net/': () =>
        new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    await expect(
      downloadToFile('https://x.fbcdn.net/a.mp4', dest(), {
        maxBytes: 100,
        timeoutMs: 15_000,
        allowedHostSuffixes: HOSTS,
        fetchImpl: f,
        resolver: publicResolver,
      }),
    ).rejects.toMatchObject({ code: 'NOT_A_VIDEO' });
  });
});
