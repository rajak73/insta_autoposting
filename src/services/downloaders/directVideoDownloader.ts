import { AppError } from '../../utils/errors.js';
import { jobFile } from '../../utils/fsSafe.js';
import { downloadToFile } from '../../utils/httpDownload.js';
import { hostMatches, type HostResolver } from '../../utils/urlSafety.js';
import type { DownloadInput, DownloadResult, ReelDownloader } from './types.js';

/**
 * Downloads a media URL that Meta delivered to us (the `url` of an `ig_reel`/`video`
 * webhook attachment) or that another adapter resolved. Only allowlisted Meta CDN hosts
 * are fetched; every redirect hop is re-validated (see httpDownload.ts).
 */
export class DirectVideoAttachmentDownloader implements ReelDownloader {
  readonly name = 'direct' as const;

  constructor(
    private readonly allowedHostSuffixes: readonly string[],
    private readonly deps: { fetchImpl?: typeof fetch; resolver?: HostResolver } = {},
  ) {}

  canHandle(url: string): Promise<boolean> {
    try {
      const u = new URL(url);
      return Promise.resolve(
        u.protocol === 'https:' && hostMatches(u.hostname, this.allowedHostSuffixes),
      );
    } catch {
      return Promise.resolve(false);
    }
  }

  async download(input: DownloadInput): Promise<DownloadResult> {
    if (!(await this.canHandle(input.url))) {
      throw new AppError('HOST_NOT_ALLOWED', 'URL is not on an allowed media host');
    }
    const dest = jobFile(input.destDir, 'source-direct.mp4');
    const res = await downloadToFile(input.url, dest, {
      maxBytes: input.maxBytes,
      timeoutMs: input.timeoutMs,
      allowedHostSuffixes: this.allowedHostSuffixes,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      ...(this.deps.resolver ? { resolver: this.deps.resolver } : {}),
    });
    return { filePath: dest, sizeBytes: res.bytes };
  }
}
