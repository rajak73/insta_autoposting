import fs from 'node:fs/promises';
import type { Logger } from '../../utils/logger.js';
import { AppError, errorCode, errorMessage } from '../../utils/errors.js';
import { sanitizeText } from '../../utils/redact.js';
import { assertRealVideo, type ProbeResult } from '../video/ffprobe.js';
import type {
  AdapterAttempt,
  DownloadResult,
  ReelDownloader,
  ReelMetadata,
  ReelRef,
} from './types.js';

export interface ChainDownloadResult {
  adapter: string;
  result: DownloadResult;
  probe: ProbeResult;
  attempts: AdapterAttempt[];
}

export interface OwnerResolution {
  metadata: ReelMetadata | null;
  attempts: AdapterAttempt[];
}

export class DownloadFailedError extends AppError {
  readonly attempts: AdapterAttempt[];
  constructor(attempts: AdapterAttempt[]) {
    super(
      'DOWNLOAD_FAILED',
      `No downloader could obtain the video (${attempts.map((a) => `${a.adapter}:${a.errorCode}`).join(', ') || 'no applicable adapter'})`,
    );
    this.attempts = attempts;
  }
}

/** Candidate URLs in preference order: canonical permalink first, then Meta's CDN URL. */
export function candidateUrls(ref: ReelRef): string[] {
  return [ref.permalink, ref.attachmentUrl].filter(
    (u): u is string => typeof u === 'string' && u.length > 0,
  );
}

function attempt(adapter: string, err?: unknown): AdapterAttempt {
  if (err === undefined) return { adapter, ok: true, at: new Date() };
  return {
    adapter,
    ok: false,
    errorCode: errorCode(err, 'DOWNLOADER_ERROR'),
    message: sanitizeText(errorMessage(err), 300),
    at: new Date(),
  };
}

/**
 * Tries each configured adapter in order until one yields a file that ffprobe confirms
 * is a real video within the size limit. Partial/invalid files are deleted between tries.
 */
export class DownloaderChain {
  constructor(
    private readonly adapters: readonly ReelDownloader[],
    private readonly probe: (file: string, signal?: AbortSignal) => Promise<ProbeResult>,
    private readonly limits: { maxBytes: number; timeoutMs: number },
    private readonly logger: Logger,
  ) {}

  get adapterNames(): string[] {
    return this.adapters.map((a) => a.name);
  }

  private async firstHandledUrl(adapter: ReelDownloader, ref: ReelRef): Promise<string | null> {
    for (const url of candidateUrls(ref)) {
      if (await adapter.canHandle(url)) return url;
    }
    return null;
  }

  /** Anonymous metadata lookup across adapters that support it (owner verification). */
  async resolveOwner(ref: ReelRef, signal?: AbortSignal): Promise<OwnerResolution> {
    const attempts: AdapterAttempt[] = [];
    for (const adapter of this.adapters) {
      if (!adapter.resolveMetadata) continue;
      const url = await this.firstHandledUrl(adapter, ref);
      if (!url) continue;
      try {
        const metadata = await adapter.resolveMetadata(url, signal);
        if (metadata?.ownerUsername) {
          attempts.push(attempt(adapter.name));
          return { metadata, attempts };
        }
        attempts.push(attempt(adapter.name, new AppError('OWNER_UNKNOWN', 'No owner in metadata')));
      } catch (err) {
        if (signal?.aborted) throw err;
        attempts.push(attempt(adapter.name, err));
        this.logger.info({ adapter: adapter.name, code: errorCode(err) }, 'owner lookup failed');
      }
    }
    return { metadata: null, attempts };
  }

  async download(
    jobId: string,
    ref: ReelRef,
    destDir: string,
    signal?: AbortSignal,
  ): Promise<ChainDownloadResult> {
    const attempts: AdapterAttempt[] = [];
    for (const adapter of this.adapters) {
      const url = await this.firstHandledUrl(adapter, ref);
      if (!url) {
        attempts.push(
          attempt(adapter.name, new AppError('NOT_APPLICABLE', 'No URL this adapter can handle')),
        );
        continue;
      }
      let result: DownloadResult | undefined;
      try {
        result = await adapter.download({
          jobId,
          url,
          ref,
          destDir,
          maxBytes: this.limits.maxBytes,
          timeoutMs: this.limits.timeoutMs,
          ...(signal ? { signal } : {}),
        });
        const { size } = await fs.stat(result.filePath);
        if (size > this.limits.maxBytes) {
          throw new AppError(
            'FILE_TOO_LARGE',
            `File is ${size} bytes (limit ${this.limits.maxBytes})`,
          );
        }
        const probe = await this.probe(result.filePath, signal);
        assertRealVideo(probe);
        attempts.push(attempt(adapter.name));
        this.logger.info({ jobId, adapter: adapter.name, bytes: size }, 'download succeeded');
        return { adapter: adapter.name, result: { ...result, sizeBytes: size }, probe, attempts };
      } catch (err) {
        if (result?.filePath) await fs.rm(result.filePath, { force: true }).catch(() => undefined);
        if (signal?.aborted) throw new AppError('ABORTED', 'Download aborted');
        attempts.push(attempt(adapter.name, err));
        this.logger.info(
          { jobId, adapter: adapter.name, code: errorCode(err, 'DOWNLOADER_ERROR') },
          'download adapter failed, trying next',
        );
      }
    }
    throw new DownloadFailedError(attempts);
  }
}
