import type { DownloaderName } from '../../config/env.js';

/** Everything known about the Reel to download. URLs here are already parsed/validated. */
export interface ReelRef {
  /** Canonical permalink, e.g. https://www.instagram.com/reel/<shortcode>/ */
  permalink?: string | null;
  shortcode?: string | null;
  reelId?: string | null;
  /** Meta CDN URL delivered in the webhook (or a user-sent MP4 attachment). */
  attachmentUrl?: string | null;
}

export interface ReelMetadata {
  ownerUsername: string | null;
  caption: string | null;
  durationSec: number | null;
  isVideo: boolean | null;
  shortcode: string | null;
  mediaId: string | null;
  /** Adapter that produced this metadata. */
  source: DownloaderName;
}

export interface DownloadInput {
  jobId: string;
  /** The URL this adapter accepted via canHandle(). */
  url: string;
  ref: ReelRef;
  destDir: string;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface DownloadResult {
  filePath: string;
  sizeBytes: number;
  metadata?: ReelMetadata;
}

export interface ReelDownloader {
  readonly name: DownloaderName;
  canHandle(url: string): Promise<boolean>;
  download(input: DownloadInput): Promise<DownloadResult>;
  /** Optional anonymous, public-only metadata lookup used for source-owner verification. */
  resolveMetadata?(url: string, signal?: AbortSignal): Promise<ReelMetadata | null>;
}

export interface AdapterAttempt {
  adapter: string;
  ok: boolean;
  errorCode?: string;
  message?: string;
  at: Date;
}
