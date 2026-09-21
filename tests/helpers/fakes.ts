import type { HostResolver } from '../../src/utils/urlSafety.js';
import type { RunResult } from '../../src/utils/subprocess.js';

/** Resolver that pretends every host resolves to a public Meta CDN address. */
export const publicResolver: HostResolver = async () => ['157.240.22.63'];

export function videoResponse(
  body: Buffer | string,
  headers: Record<string, string> = {},
): Response {
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(buf.length), ...headers },
  });
}

export function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

/** fetch() stub routing by URL; records every requested URL. */
export function fakeFetch(
  routes: Record<string, () => Response>,
): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!route) return new Response('not found', { status: 404 });
    return route[1]();
  }) as typeof fetch & { calls: string[] };
  fn.calls = calls;
  return fn;
}

export function runResult(partial: Partial<RunResult>): RunResult {
  return {
    exitCode: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    durationMs: 1,
    ...partial,
  };
}

/** JSON response helper for Graph API mocks. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
