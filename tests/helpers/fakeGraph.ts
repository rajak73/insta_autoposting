import { jsonResponse } from './fakes.js';

export interface GraphCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | null;
}

type Handler = (call: GraphCall) => Response | Promise<Response>;

/**
 * In-memory stand-in for graph.instagram.com. Routes are "METHOD path-regex". Every call
 * is recorded so tests can assert exactly which endpoints were (or were not) hit.
 */
export function fakeGraph(routes: Record<string, Handler>) {
  const calls: GraphCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/v\d+\.\d+\//, '');
    const headers = new Headers(init?.headers);
    const call: GraphCall = {
      method,
      path,
      query: Object.fromEntries(url.searchParams.entries()),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      authorization: headers.get('authorization'),
    };
    calls.push(call);
    for (const [key, handler] of Object.entries(routes)) {
      const [m, pattern] = key.split(' ') as [string, string];
      if (m === method && new RegExp(`^${pattern}$`).test(path)) return handler(call);
    }
    return jsonResponse({ error: { message: `no route for ${method} ${path}`, code: 100 } }, 400);
  }) as typeof fetch;
  return {
    fetchImpl,
    calls,
    count: (method: string, pattern: RegExp) =>
      calls.filter((c) => c.method === method && pattern.test(c.path)).length,
  };
}
