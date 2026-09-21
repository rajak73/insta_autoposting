import { randomUUID } from 'node:crypto';
import { AppError } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';
import { backoffDelay, sleep as defaultSleep, type Sleep } from '../../utils/retry.js';
import { GraphApiError, type GraphClient } from './graphClient.js';

export type ContainerStatusCode = 'IN_PROGRESS' | 'FINISHED' | 'PUBLISHED' | 'ERROR' | 'EXPIRED';

export interface PublishRequest {
  jobId: string;
  videoUrl: string;
  caption: string;
  shareToFeed: boolean;
  /** Resume with a container created earlier (e.g. after a restart) instead of creating one. */
  existingContainerId?: string | null;
  /** Persist the container ID *before* polling so a crash can never lead to a second container publish. */
  onContainerCreated: (containerId: string) => Promise<void>;
  onStatus?: (status: ContainerStatusCode) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface PublishResult {
  containerId: string;
  mediaId: string | null;
  permalink: string | null;
  dryRun: boolean;
  /** Container was already published (resumed after a crash); media ID may be unknown. */
  alreadyPublished?: boolean;
  /** Last status_code Meta reported, or DRY_RUN_SIMULATED when no API call was made. */
  containerStatus: string;
}

export interface ReelPublisher {
  readonly dryRun: boolean;
  publish(req: PublishRequest): Promise<PublishResult>;
}

/** Publishing error that states whether anything could have been published. */
export class PublishError extends AppError {
  /** True when Instagram definitely did not publish anything, so a retry is safe. */
  readonly safeToRetry: boolean;
  /** True when the container is unusable and a retry needs a fresh one. */
  readonly containerUnusable: boolean;
  constructor(
    code: string,
    message: string,
    opts: { safeToRetry: boolean; containerUnusable: boolean; cause?: unknown },
  ) {
    super(code, message, { retryable: opts.safeToRetry, cause: opts.cause });
    this.safeToRetry = opts.safeToRetry;
    this.containerUnusable = opts.containerUnusable;
  }
}

export interface PollOptions {
  initialMs: number;
  maxMs: number;
  timeoutMs: number;
  sleep?: Sleep;
  now?: () => number;
}

interface ContainerStatus {
  id?: string;
  status_code?: ContainerStatusCode;
  status?: string;
}

/**
 * Operations on Reel containers that never publish anything. Used by both the real
 * publisher and the dry-run container validation.
 */
export class ReelContainerApi {
  constructor(
    private readonly graph: GraphClient,
    private readonly igUserId: string,
    private readonly poll: PollOptions,
    private readonly logger: Logger,
  ) {}

  async createContainer(
    videoUrl: string,
    caption: string,
    shareToFeed: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = await this.graph.request<{ id?: string }>('POST', `${this.igUserId}/media`, {
      json: { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: shareToFeed },
      ...(signal ? { signal } : {}),
    });
    if (!res.id)
      throw new PublishError('CONTAINER_CREATE_FAILED', 'Instagram returned no container ID', {
        safeToRetry: true,
        containerUnusable: true,
      });
    return res.id;
  }

  async status(containerId: string, signal?: AbortSignal): Promise<ContainerStatus> {
    return this.graph.request<ContainerStatus>('GET', containerId, {
      query: { fields: 'status_code,status' },
      ...(signal ? { signal } : {}),
    });
  }

  /**
   * Poll with exponential backoff until the container leaves IN_PROGRESS.
   * Resolves FINISHED or PUBLISHED; throws PublishError for ERROR/EXPIRED/timeout.
   */
  async waitUntilReady(
    containerId: string,
    onStatus?: (s: ContainerStatusCode) => Promise<void> | void,
    signal?: AbortSignal,
  ): Promise<'FINISHED' | 'PUBLISHED'> {
    const sleep = this.poll.sleep ?? defaultSleep;
    const now = this.poll.now ?? Date.now;
    const deadline = now() + this.poll.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      let s: ContainerStatus;
      try {
        s = await this.status(containerId, signal);
      } catch (err) {
        if (err instanceof GraphApiError && !err.retryable) {
          // e.g. container ID no longer exists → treat like an expired container
          throw new PublishError('CONTAINER_UNAVAILABLE', err.message, {
            safeToRetry: true,
            containerUnusable: true,
            cause: err,
          });
        }
        if (now() >= deadline) throw err;
        await sleep(backoffDelay(attempt, this.poll.initialMs, this.poll.maxMs), signal);
        continue;
      }
      const code = s.status_code ?? 'IN_PROGRESS';
      await onStatus?.(code);
      this.logger.debug({ containerId, code, attempt }, 'container status');
      if (code === 'FINISHED' || code === 'PUBLISHED') return code;
      if (code === 'ERROR') {
        throw new PublishError(
          'CONTAINER_ERROR',
          `Instagram could not process the video${s.status ? `: ${s.status}` : ''}`,
          {
            safeToRetry: true,
            containerUnusable: true,
          },
        );
      }
      if (code === 'EXPIRED') {
        throw new PublishError(
          'CONTAINER_EXPIRED',
          'The media container expired before publishing',
          {
            safeToRetry: true,
            containerUnusable: true,
          },
        );
      }
      if (now() >= deadline) {
        throw new PublishError(
          'PUBLISH_TIMEOUT',
          'Instagram is still processing the video; try POST again later',
          {
            safeToRetry: true,
            containerUnusable: false,
          },
        );
      }
      await sleep(backoffDelay(attempt, this.poll.initialMs, this.poll.maxMs), signal);
    }
  }

  /** Returns true when the publishing quota is exhausted. Failures to check are non-fatal. */
  async quotaExhausted(signal?: AbortSignal): Promise<boolean> {
    try {
      const res = await this.graph.request<{
        data?: { quota_usage?: number; config?: { quota_total?: number } }[];
      }>('GET', `${this.igUserId}/content_publishing_limit`, {
        query: { fields: 'quota_usage,config' },
        ...(signal ? { signal } : {}),
      });
      const d = res.data?.[0];
      return (
        typeof d?.quota_usage === 'number' &&
        typeof d.config?.quota_total === 'number' &&
        d.quota_usage >= d.config.quota_total
      );
    } catch (err) {
      this.logger.warn(
        { code: (err as AppError).code },
        'could not check publishing quota; continuing',
      );
      return false;
    }
  }
}

/** Real publisher: official Content Publishing API (container → poll → media_publish → permalink). */
export class GraphReelPublisher implements ReelPublisher {
  readonly dryRun = false;

  constructor(
    private readonly graph: GraphClient,
    private readonly containers: ReelContainerApi,
    private readonly igUserId: string,
    private readonly logger: Logger,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    let containerId = req.existingContainerId ?? null;
    if (!containerId) {
      if (await this.containers.quotaExhausted(req.signal)) {
        throw new PublishError(
          'PUBLISH_QUOTA_EXCEEDED',
          'The 24-hour Instagram publishing limit has been reached',
          {
            safeToRetry: true,
            containerUnusable: false,
          },
        );
      }
      try {
        containerId = await this.containers.createContainer(
          req.videoUrl,
          req.caption,
          req.shareToFeed,
          req.signal,
        );
      } catch (err) {
        if (err instanceof PublishError) throw err;
        throw new PublishError('CONTAINER_CREATE_FAILED', (err as Error).message, {
          safeToRetry: true,
          containerUnusable: true,
          cause: err,
        });
      }
      await req.onContainerCreated(containerId);
      this.logger.info({ jobId: req.jobId, containerId }, 'reel container created');
    }

    const ready = await this.containers.waitUntilReady(containerId, req.onStatus, req.signal);
    if (ready === 'PUBLISHED') {
      // Resumed after a crash: this container was already published. Never publish again.
      return {
        containerId,
        mediaId: null,
        permalink: null,
        dryRun: false,
        alreadyPublished: true,
        containerStatus: 'PUBLISHED',
      };
    }

    let mediaId: string;
    try {
      const res = await this.graph.request<{ id?: string }>(
        'POST',
        `${this.igUserId}/media_publish`,
        {
          json: { creation_id: containerId },
          ...(req.signal ? { signal: req.signal } : {}),
        },
      );
      if (!res.id) throw new AppError('PUBLISH_NO_ID', 'media_publish returned no media ID');
      mediaId = res.id;
    } catch (err) {
      // Ambiguous failure: check whether the publish actually happened before reporting.
      const after = await this.containers.status(containerId, req.signal).catch(() => null);
      if (after?.status_code === 'PUBLISHED') {
        return {
          containerId,
          mediaId: null,
          permalink: null,
          dryRun: false,
          alreadyPublished: true,
          containerStatus: 'PUBLISHED',
        };
      }
      const definite = after?.status_code === 'FINISHED';
      throw new PublishError('PUBLISH_FAILED', (err as Error).message, {
        safeToRetry: definite,
        containerUnusable: false,
        cause: err,
      });
    }
    this.logger.info({ jobId: req.jobId, mediaId }, 'reel published');

    // Published fine at this point; the link is best-effort.
    const permalink = await this.graph
      .request<{ permalink?: string }>('GET', mediaId, {
        query: { fields: 'permalink,shortcode' },
        ...(req.signal ? { signal: req.signal } : {}),
      })
      .then((m) => m.permalink ?? null)
      .catch(() => null);
    return { containerId, mediaId, permalink, dryRun: false, containerStatus: 'PUBLISHED' };
  }
}

/**
 * DRY_RUN publisher. It has no code path to media_publish. With
 * DRY_RUN_VALIDATE_CONTAINER=true it creates a real container and waits for FINISHED —
 * proving Meta can fetch and accept the video — but still never publishes it (unpublished
 * containers expire after 24h).
 */
export class DryRunPublisher implements ReelPublisher {
  readonly dryRun = true;

  constructor(
    private readonly logger: Logger,
    private readonly containers: ReelContainerApi | null,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (!req.videoUrl.startsWith('https://')) {
      throw new PublishError('INVALID_VIDEO_URL', 'video_url must be an https URL', {
        safeToRetry: true,
        containerUnusable: true,
      });
    }
    if (req.caption.length > 2200) {
      throw new PublishError('CAPTION_TOO_LONG', 'Caption exceeds 2200 characters', {
        safeToRetry: true,
        containerUnusable: true,
      });
    }
    let containerId = `dry-run-${randomUUID()}`;
    let containerStatus = 'DRY_RUN_SIMULATED';
    if (this.containers) {
      containerId = await this.containers.createContainer(
        req.videoUrl,
        req.caption,
        req.shareToFeed,
        req.signal,
      );
      await req.onContainerCreated(containerId);
      // FINISHED here means Meta fetched and accepted the video. media_publish is never called.
      containerStatus = await this.containers.waitUntilReady(containerId, req.onStatus, req.signal);
      this.logger.info(
        { jobId: req.jobId, containerId, containerStatus },
        'DRY RUN: container validated; NOT publishing',
      );
    } else {
      await req.onContainerCreated(containerId);
      this.logger.info(
        { jobId: req.jobId, captionLength: req.caption.length },
        'DRY RUN: publish simulated; nothing sent to Instagram',
      );
    }
    return { containerId, mediaId: null, permalink: null, dryRun: true, containerStatus };
  }
}
