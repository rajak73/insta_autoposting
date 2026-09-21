import { AppError } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';
import { sanitizeText } from '../../utils/redact.js';

export interface GraphErrorBody {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    error_user_title?: string;
    error_user_msg?: string;
    fbtrace_id?: string;
  };
}

/** A sanitized Graph API error (never contains the access token). */
export class GraphApiError extends AppError {
  readonly status: number;
  readonly graphCode: number | undefined;
  readonly subcode: number | undefined;
  readonly fbtraceId: string | undefined;

  constructor(status: number, body: GraphErrorBody | undefined, path: string) {
    const e = body?.error;
    const detail = e?.error_user_msg ?? e?.message ?? `HTTP ${status}`;
    super('GRAPH_API_ERROR', sanitizeText(`Instagram API ${path}: ${detail}`, 400), {
      // Transient: rate limits (4, 17, 32, 613), temporary errors (1, 2), HTTP 5xx.
      retryable: status >= 500 || [1, 2, 4, 17, 32, 341, 613].includes(e?.code ?? -1),
    });
    this.name = 'GraphApiError';
    this.status = status;
    this.graphCode = e?.code;
    this.subcode = e?.error_subcode;
    this.fbtraceId = e?.fbtrace_id;
  }
}

export type TokenSource = () => Promise<string>;

export interface GraphClientOptions {
  host: string;
  version: string;
  token: TokenSource;
  logger: Logger;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Query = Record<string, string | number | boolean | undefined>;

/**
 * Thin client for graph.instagram.com. The access token is sent in the Authorization
 * header (not the URL) so it never appears in proxy/access logs.
 */
export class GraphClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: GraphClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  url(path: string, query?: Query): string {
    const clean = path.replace(/^\/+/, '');
    if (!/^[A-Za-z0-9_/.-]+$/.test(clean))
      throw new AppError('INVALID_GRAPH_PATH', 'Invalid Graph API path');
    const u = new URL(`${this.o.host}/${this.o.version}/${clean}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    opts: { query?: Query; json?: unknown; signal?: AbortSignal; token?: string } = {},
  ): Promise<T> {
    const token = opts.token ?? (await this.o.token());
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? 30_000);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
    };
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), { method, headers, body, signal });
    } catch (err) {
      if (opts.signal?.aborted) throw new AppError('ABORTED', 'Request aborted');
      throw new AppError('GRAPH_NETWORK_ERROR', `Network error calling Instagram API ${path}`, {
        cause: err,
        retryable: true,
      });
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = undefined;
    }
    if (!res.ok || (parsed as GraphErrorBody | undefined)?.error) {
      const err = new GraphApiError(res.status, parsed as GraphErrorBody | undefined, path);
      this.o.logger.warn(
        {
          path,
          status: res.status,
          graphCode: err.graphCode,
          subcode: err.subcode,
          fbtraceId: err.fbtraceId,
        },
        'Instagram API error',
      );
      throw err;
    }
    return parsed as T;
  }
}
