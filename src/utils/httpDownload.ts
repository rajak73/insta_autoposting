import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { AppError } from './errors.js';
import { assertSafeFetchUrl, type HostResolver, systemResolver } from './urlSafety.js';

export interface HttpDownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  allowedHostSuffixes: readonly string[];
  maxRedirects?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  resolver?: HostResolver;
  /** Accept responses whose Content-Type matches (a missing header is accepted). */
  acceptContentType?: RegExp;
}

export interface HttpDownloadResult {
  bytes: number;
  contentType: string | null;
  finalHost: string;
}

const DEFAULT_ACCEPT = /^(video\/|application\/octet-stream|binary\/octet-stream)/i;

/**
 * Stream an allowlisted HTTPS URL to `destPath` with SSRF checks on every redirect hop,
 * a hard byte limit and a wall-clock timeout. Partial files are removed on any failure.
 */
export async function downloadToFile(
  url: string,
  destPath: string,
  opts: HttpDownloadOptions,
): Promise<HttpDownloadResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const resolver = opts.resolver ?? systemResolver;
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const accept = opts.acceptContentType ?? DEFAULT_ACCEPT;
  const maxRedirects = opts.maxRedirects ?? 5;

  let current = url;
  let response: Response | undefined;
  try {
    for (let hop = 0; ; hop++) {
      await assertSafeFetchUrl(current, opts.allowedHostSuffixes, resolver);
      response = await fetchImpl(current, {
        redirect: 'manual',
        signal,
        headers: { accept: 'video/*,application/octet-stream;q=0.9,*/*;q=0.1' },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new AppError('HTTP_ERROR', 'Redirect without Location header');
        if (hop >= maxRedirects) throw new AppError('HTTP_ERROR', 'Too many redirects');
        current = new URL(location, current).toString();
        continue;
      }
      break;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new AppError('HTTP_ERROR', `Media host responded with HTTP ${response.status}`, {
        retryable: response.status >= 500 || response.status === 429,
        details: { status: response.status },
      });
    }
    const contentType = response.headers.get('content-type');
    if (contentType && !accept.test(contentType)) {
      await response.body?.cancel();
      throw new AppError('NOT_A_VIDEO', `Unexpected content type ${contentType.split(';')[0]}`);
    }
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      await response.body?.cancel();
      throw new AppError('FILE_TOO_LARGE', `File is ${declared} bytes (limit ${opts.maxBytes})`);
    }
    if (!response.body) throw new AppError('HTTP_ERROR', 'Empty response body');

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > opts.maxBytes) {
          cb(new AppError('FILE_TOO_LARGE', `Download exceeded ${opts.maxBytes} bytes`));
          return;
        }
        cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      limiter,
      fs.createWriteStream(destPath, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    if (bytes === 0) throw new AppError('EMPTY_FILE', 'Downloaded file is empty');
    return { bytes, contentType, finalHost: new URL(current).hostname };
  } catch (err) {
    await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
    if (err instanceof AppError) throw err;
    if (timeout.aborted) throw new AppError('TIMEOUT', 'Download timed out', { retryable: true });
    if (opts.signal?.aborted) throw new AppError('ABORTED', 'Download aborted');
    throw new AppError('HTTP_ERROR', 'Download failed', { cause: err, retryable: true });
  }
}
