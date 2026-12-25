import path from 'node:path';
import type { AppConfig } from '../../config/env.js';
import type { JobRecord, MediaInfo, SourceKind } from '../../models/Job.js';
import {
  AppError,
  errorCode,
  errorMessage,
  IllegalTransitionError,
  StateConflictError,
} from '../../utils/errors.js';
import { ensureJobDir, removeInside } from '../../utils/fsSafe.js';
import { canonicalReelUrl, shortcodeFromReelVideoId } from '../../utils/instagramUrls.js';
import type { Logger } from '../../utils/logger.js';
import { sanitizeText } from '../../utils/redact.js';
import { DownloadFailedError, type DownloaderChain } from '../downloaders/downloaderChain.js';
import type { AdapterAttempt, ReelRef } from '../downloaders/types.js';
import { Messages } from '../instagram/messages.js';
import type { Messenger } from '../instagram/messenger.js';
import { PublishError, type ReelPublisher } from '../instagram/publisher.js';
import type { ObjectStorage } from '../storage/objectStorage.js';
import type { FfmpegService } from '../video/ffmpegService.js';
import type { ProbeResult } from '../video/ffprobe.js';
import { renderCaption, validateCaption } from './caption.js';
import type { Command } from './commandParser.js';
import type { DataSubject, JobRepository } from './jobRepository.js';
import type { JobRunner } from './jobRunner.js';
import { normalizeUsername, type SourceVerifier } from './sourceVerifier.js';
import { IN_FLIGHT_STATES, isTerminal, WAITING_STATES } from './stateMachine.js';

export interface JobServiceDeps {
  config: AppConfig;
  repo: JobRepository;
  chain: DownloaderChain;
  verifier: SourceVerifier;
  ffmpeg: FfmpegService;
  storage: ObjectStorage;
  publisher: ReelPublisher;
  messenger: Messenger;
  processingRunner: JobRunner;
  publishRunner: JobRunner;
  logger: Logger;
  now?: () => Date;
}

export interface ReelShareInput {
  senderId: string;
  messageId: string;
  sourceKind: SourceKind;
  permalink?: string | null;
  shortcode?: string | null;
  reelId?: string | null;
  attachmentUrl?: string | null;
  title?: string | null;
}

const VIDEO_DM_MAX_BYTES = 25 * 1024 * 1024;

/** Local files are deleted on every exit path; the job must not keep pointing at them. */
const CLEAR_LOCAL_PATHS = {
  'localPaths.workDir': null,
  'localPaths.source': null,
  'localPaths.processed': null,
  'localPaths.thumbnail': null,
} as const;

function mediaInfo(p: ProbeResult): MediaInfo {
  return {
    durationSec: p.durationSec,
    width: p.video?.displayWidth ?? null,
    height: p.video?.displayHeight ?? null,
    fps: p.video?.fps ?? null,
    hasAudio: p.audio !== null,
    videoCodec: p.video?.codec ?? null,
    audioCodec: p.audio?.codec ?? null,
    sizeBytes: p.sizeBytes,
  };
}

function jobError(err: unknown, fallback = 'INTERNAL_ERROR') {
  return {
    code: errorCode(err, fallback),
    message: sanitizeText(errorMessage(err), 400),
    at: new Date(),
  };
}

/**
 * Orchestrates the whole lifecycle:
 *   share → VALIDATING (owner allowlist) → DOWNLOADING → PROCESSING → UPLOADING_PREVIEW →
 *   AWAITING_CONFIRMATION → (POST) PUBLISHING → PUBLISHED
 * Every state change is an atomic compare-and-set; a concurrent CANCEL surfaces here as
 * a StateConflictError, after which the pipeline stops and removes what it created.
 */
export class JobService {
  private readonly now: () => Date;

  constructor(private readonly d: JobServiceDeps) {
    this.now = d.now ?? (() => new Date());
  }

  private get cfg() {
    return this.d.config;
  }

  private minutesFromNow(minutes: number): Date {
    return new Date(this.now().getTime() + minutes * 60_000);
  }

  // ---------------------------------------------------------------- DMs

  /** Send a DM and record the real outcome on the job. Failures are recorded, never hidden. */
  async notify(
    job: Pick<JobRecord, 'jobId' | 'senderId'>,
    text: string,
    quickReplies?: readonly string[],
  ): Promise<boolean> {
    try {
      const out = await this.d.messenger.sendText(job.senderId, text, quickReplies);
      await this.d.repo.update(job.jobId, {
        lastDm: { status: out.status, at: this.now(), error: null },
      });
      return out.status === 'sent';
    } catch (err) {
      this.d.logger.warn({ jobId: job.jobId, code: errorCode(err) }, 'DM delivery failed');
      await this.d.repo
        .update(job.jobId, {
          lastDm: { status: 'failed', at: this.now(), error: sanitizeText(errorMessage(err), 300) },
        })
        .catch(() => undefined);
      return false;
    }
  }

  async sendToSender(senderId: string, text: string): Promise<void> {
    try {
      await this.d.messenger.sendText(senderId, text);
    } catch (err) {
      this.d.logger.warn({ code: errorCode(err) }, 'DM delivery failed');
    }
  }

  // ---------------------------------------------------------------- intake

  buildRef(
    input: Pick<ReelShareInput, 'permalink' | 'shortcode' | 'reelId' | 'attachmentUrl'>,
  ): ReelRef {
    const shortcode = input.shortcode ?? shortcodeFromReelVideoId(input.reelId);
    return {
      permalink: input.permalink ?? (shortcode ? canonicalReelUrl(shortcode) : null),
      shortcode: shortcode ?? null,
      reelId: input.reelId ?? null,
      attachmentUrl: input.attachmentUrl ?? null,
    };
  }

  /** A Reel was shared (webhook) or submitted (admin API). Creates at most one job per message. */
  async handleReelShare(
    input: ReelShareInput,
  ): Promise<{ job: JobRecord | null; created: boolean }> {
    const ref = this.buildRef(input);
    let active = await this.d.repo.findActiveForReel({
      reelId: ref.reelId,
      shortcode: ref.shortcode,
    });
    // A failed job only waits for the sweep; sharing the Reel again (as the DM asks) starts over.
    if (active?.state === 'PROCESSING_FAILED' && active.originalMessageId !== input.messageId) {
      await this.retire(active);
      active = null;
    }
    if (active && active.originalMessageId !== input.messageId) {
      await this.sendToSender(
        input.senderId,
        Messages.duplicateReel(active.confirmationCode, active.state),
      );
      return { job: active, created: false };
    }
    const published = await this.d.repo.findPublishedForReel({
      reelId: ref.reelId,
      shortcode: ref.shortcode,
    });
    if (published) {
      await this.sendToSender(
        input.senderId,
        Messages.duplicatePublished(published.publishedPermalink ?? null),
      );
      return { job: published, created: false };
    }

    const { job, created } = await this.d.repo.create({
      senderId: input.senderId,
      sourceKind: input.sourceKind,
      originalMessageId: input.messageId,
      sourceReelUrl: ref.permalink ?? null,
      sourceAttachmentUrl: ref.attachmentUrl ?? null,
      sourceReelId: ref.reelId ?? null,
      sourceShortcode: ref.shortcode ?? null,
      // Meta's `title` for a shared Reel; replaced by the verified caption when available.
      originalCaption: input.title ?? null,
      dryRun: this.d.publisher.dryRun,
    });
    if (!created) return { job, created };

    this.d.logger.info(
      { jobId: job.jobId, code: job.confirmationCode, kind: input.sourceKind },
      'job created',
    );
    await this.notify(job, Messages.received());
    this.d.processingRunner.enqueue(job.jobId, (signal) => this.runPipeline(job.jobId, signal));
    return { job, created };
  }

  /** The operator sent a video file: attach it to their job that is waiting for the original MP4. */
  async handleVideoAttachment(
    senderId: string,
    messageId: string,
    url: string,
  ): Promise<JobRecord | null> {
    const waiting = await this.d.repo.findAwaitingMp4(senderId, this.now());
    if (!waiting) {
      await this.sendToSender(senderId, Messages.mp4WithoutJob());
      return null;
    }
    let job: JobRecord;
    try {
      job = await this.d.repo.transition(waiting.jobId, 'DOWNLOADING', {
        from: ['DOWNLOAD_FAILED'],
        set: { sourceAttachmentUrl: url, error: null },
        note: 'original MP4 received',
      });
    } catch (err) {
      if (err instanceof StateConflictError) return null;
      throw err;
    }
    await this.d.repo.update(job.jobId, {}, { push: { relatedMessageIds: messageId } });
    await this.notify(job, Messages.mp4Received(job.confirmationCode));
    this.d.processingRunner.enqueue(job.jobId, (signal) =>
      this.guard(job.jobId, () =>
        this.runFromDownload(job.jobId, signal, { attachmentOnly: true }),
      ),
    );
    return job;
  }

  // ---------------------------------------------------------------- pipeline

  /** Wraps pipeline steps: concurrent state changes stop quietly; unexpected errors fail the job. */
  private async guard(jobId: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      if (err instanceof StateConflictError || errorCode(err) === 'ABORTED') {
        this.d.logger.info({ jobId }, 'pipeline stopped: job changed state (e.g. cancelled)');
        const latest = await this.d.repo.findByJobId(jobId);
        if (latest && isTerminal(latest.state)) await this.cleanupArtifacts(latest);
        else
          await removeInside(this.cfg.jobs.tempDir, path.join(this.cfg.jobs.tempDir, jobId)).catch(
            () => undefined,
          );
        return;
      }
      this.d.logger.error(
        { jobId, code: errorCode(err), msg: sanitizeText(errorMessage(err)) },
        'pipeline error',
      );
      await removeInside(this.cfg.jobs.tempDir, path.join(this.cfg.jobs.tempDir, jobId)).catch(
        () => undefined,
      );
      try {
        const failed = await this.d.repo.transition(jobId, 'PROCESSING_FAILED', {
          set: { error: jobError(err), ...CLEAR_LOCAL_PATHS },
        });
        await this.deleteRemote(failed);
        await this.notify(
          failed,
          Messages.processingFailed(failed.confirmationCode, 'an internal error occurred'),
        );
      } catch {
        // job already in a state that cannot fail (e.g. cancelled) — nothing else to do
      }
    }
  }

  async runPipeline(jobId: string, signal: AbortSignal): Promise<void> {
    await this.guard(jobId, async () => {
      await this.d.repo.transition(jobId, 'VALIDATING', { from: ['RECEIVED'] });
      const job = (await this.d.repo.findByJobId(jobId, { withSecrets: true }))!;
      const ref = this.buildRef({
        permalink: job.sourceReelUrl,
        shortcode: job.sourceShortcode,
        reelId: job.sourceReelId,
        attachmentUrl: job.sourceAttachmentUrl,
      });

      // Owner verification happens BEFORE any media download.
      const verdict = await this.d.verifier.verify(ref, signal);
      await this.recordAttempts(jobId, verdict.attempts, 'metadata');
      this.d.logger.info(
        { jobId, verdict: verdict.status, owner: 'owner' in verdict ? verdict.owner : null },
        'source verification',
      );

      if (verdict.status === 'allowed') {
        await this.d.repo.transition(jobId, 'DOWNLOADING', {
          from: ['VALIDATING'],
          set: {
            sourceOwnerUsername: verdict.owner,
            sourceVerifiedBy: verdict.verifiedBy,
            originalCaption: verdict.metadata.caption ?? job.originalCaption ?? null,
            sourceShortcode: job.sourceShortcode ?? verdict.metadata.shortcode ?? null,
          },
          note: `owner @${verdict.owner} verified by ${verdict.verifiedBy}`,
        });
        await this.runFromDownload(jobId, signal);
        return;
      }
      if (verdict.status === 'not_allowed') {
        const rejected = await this.d.repo.transition(jobId, 'REJECTED', {
          from: ['VALIDATING'],
          set: {
            sourceOwnerUsername: verdict.owner,
            error: {
              code: 'SOURCE_NOT_ALLOWED',
              message: `@${verdict.owner} is not allowlisted`,
              at: this.now(),
            },
          },
        });
        await this.notify(rejected, Messages.sourceNotAllowed(verdict.owner));
        return;
      }
      // unverified
      if (this.cfg.jobs.allowManualSourceConfirmation) {
        const waiting = await this.d.repo.transition(jobId, 'AWAITING_SOURCE_CONFIRMATION', {
          from: ['VALIDATING'],
          set: { codeExpiresAt: this.minutesFromNow(this.cfg.jobs.codeExpiryMinutes) },
        });
        await this.notify(waiting, Messages.sourceUnverified(waiting.confirmationCode, true));
      } else {
        const rejected = await this.d.repo.transition(jobId, 'REJECTED', {
          from: ['VALIDATING'],
          set: {
            error: {
              code: 'SOURCE_UNVERIFIED',
              message: 'Reel owner could not be verified',
              at: this.now(),
            },
          },
        });
        await this.notify(rejected, Messages.sourceUnverified(rejected.confirmationCode, false));
      }
    });
  }

  private async recordAttempts(
    jobId: string,
    attempts: AdapterAttempt[],
    suffix?: string,
  ): Promise<void> {
    if (attempts.length === 0) return;
    await this.d.repo.update(
      jobId,
      {},
      {
        push: {
          downloadAttempts: {
            $each: attempts.map((a) => ({
              ...a,
              adapter: suffix ? `${a.adapter}:${suffix}` : a.adapter,
            })),
          },
        },
      },
    );
  }

  private async runFromDownload(
    jobId: string,
    signal: AbortSignal,
    opts: { attachmentOnly?: boolean } = {},
  ): Promise<void> {
    const job = await this.d.repo.findByJobId(jobId, { withSecrets: true });
    if (!job || job.state !== 'DOWNLOADING') return;
    const code = job.confirmationCode;
    const tempRoot = this.cfg.jobs.tempDir;
    const workDir = await ensureJobDir(tempRoot, jobId);
    await this.d.repo.update(jobId, { 'localPaths.workDir': workDir });

    // ---- DOWNLOADING
    const ref: ReelRef = opts.attachmentOnly
      ? { attachmentUrl: job.sourceAttachmentUrl ?? null }
      : this.buildRef({
          permalink: job.sourceReelUrl,
          shortcode: job.sourceShortcode,
          reelId: job.sourceReelId,
          attachmentUrl: job.sourceAttachmentUrl,
        });
    let dl;
    try {
      dl = await this.d.chain.download(jobId, ref, workDir, signal);
    } catch (err) {
      if (!(err instanceof DownloadFailedError)) throw err;
      await this.recordAttempts(jobId, err.attempts);
      await removeInside(tempRoot, workDir);
      const failed = await this.d.repo.transition(jobId, 'DOWNLOAD_FAILED', {
        from: ['DOWNLOADING'],
        set: {
          error: jobError(err),
          codeExpiresAt: this.minutesFromNow(this.cfg.jobs.codeExpiryMinutes),
          ...CLEAR_LOCAL_PATHS,
        },
      });
      await this.notify(failed, Messages.downloadFailed(code));
      return;
    }
    await this.recordAttempts(jobId, dl.attempts);

    // Cross-check: if the downloader reports an owner, it must match the verified owner.
    const dlOwner = dl.result.metadata?.ownerUsername
      ? normalizeUsername(dl.result.metadata.ownerUsername)
      : null;
    if (dlOwner && job.sourceOwnerUsername && dlOwner !== job.sourceOwnerUsername) {
      await removeInside(tempRoot, workDir);
      const rejected = await this.d.repo.transition(jobId, 'REJECTED', {
        from: ['DOWNLOADING'],
        set: {
          ...CLEAR_LOCAL_PATHS,
          error: {
            code: 'OWNER_MISMATCH',
            message: `downloaded media belongs to @${dlOwner}`,
            at: this.now(),
          },
        },
      });
      await this.cleanupArtifacts(rejected);
      await this.notify(rejected, Messages.ownerMismatch(job.sourceOwnerUsername, dlOwner));
      return;
    }

    await this.d.repo.transition(jobId, 'PROCESSING', {
      from: ['DOWNLOADING'],
      set: {
        downloaderUsed: dl.adapter,
        'localPaths.source': dl.result.filePath,
        sourceMedia: mediaInfo(dl.probe),
      },
      note: `downloaded via ${dl.adapter}`,
    });

    // ---- PROCESSING
    let processed;
    try {
      processed = await this.d.ffmpeg.process(dl.result.filePath, workDir, signal);
    } catch (err) {
      if (signal.aborted) throw new AppError('ABORTED', 'aborted');
      await removeInside(tempRoot, workDir);
      const failed = await this.d.repo.transition(jobId, 'PROCESSING_FAILED', {
        from: ['PROCESSING'],
        set: { error: jobError(err, 'PROCESSING_FAILED'), ...CLEAR_LOCAL_PATHS },
      });
      await this.notify(
        failed,
        Messages.processingFailed(code, sanitizeText(errorMessage(err), 200)),
      );
      return;
    }
    await this.d.repo.transition(jobId, 'UPLOADING_PREVIEW', {
      from: ['PROCESSING'],
      set: {
        outputMedia: mediaInfo(processed.outputProbe),
        'localPaths.processed': processed.outputPath,
        'localPaths.thumbnail': processed.thumbnailPath,
      },
    });

    // ---- UPLOADING_PREVIEW
    const storage = this.d.storage;
    const keys = {
      processed: storage.keyFor(jobId, 'processed'),
      thumbnail: storage.keyFor(jobId, 'thumbnail'),
      original: this.cfg.r2?.uploadOriginal ? storage.keyFor(jobId, 'original') : null,
    };
    const uploaded: string[] = [];
    let previewUrl: string;
    try {
      for (const [kind, key, file, type] of [
        ['processed', keys.processed, processed.outputPath, 'video/mp4'],
        ['thumbnail', keys.thumbnail, processed.thumbnailPath, 'image/jpeg'],
        ...(keys.original
          ? [['original', keys.original, dl.result.filePath, 'video/mp4'] as const]
          : []),
      ] as const) {
        await storage.upload(key, file, type);
        uploaded.push(key);
        // Record each key immediately so a concurrent CANCEL can delete it.
        await this.d.repo.update(jobId, { [`r2Keys.${kind}`]: key });
      }
      previewUrl = await storage.getUrl(keys.processed, this.cfg.jobs.previewExpiryMinutes * 60);
    } catch (err) {
      await storage.delete(uploaded).catch(() => undefined);
      await removeInside(tempRoot, workDir);
      const failed = await this.d.repo.transition(jobId, 'PROCESSING_FAILED', {
        from: ['UPLOADING_PREVIEW'],
        set: { error: jobError(err, 'UPLOAD_FAILED'), ...CLEAR_LOCAL_PATHS },
      });
      await this.notify(
        failed,
        Messages.processingFailed(code, 'the preview could not be uploaded'),
      );
      return;
    }

    const fresh = (await this.d.repo.findByJobId(jobId))!;
    const caption =
      fresh.finalCaption ??
      renderCaption(this.cfg.caption.template, {
        original_caption: fresh.originalCaption,
        source_username: fresh.sourceOwnerUsername,
        watermark_text: this.cfg.watermark.text,
      });
    let ready: JobRecord;
    try {
      ready = await this.d.repo.transition(jobId, 'AWAITING_CONFIRMATION', {
        from: ['UPLOADING_PREVIEW'],
        set: {
          finalCaption: caption,
          codeExpiresAt: this.minutesFromNow(this.cfg.jobs.codeExpiryMinutes),
          previewUrlExpiresAt: this.cfg.r2?.publicBaseUrl
            ? null
            : this.minutesFromNow(this.cfg.jobs.previewExpiryMinutes),
          ...CLEAR_LOCAL_PATHS,
        },
      });
    } catch (err) {
      if (err instanceof StateConflictError) await storage.delete(uploaded).catch(() => undefined);
      throw err;
    }
    // R2 now holds the preview; local copies are not kept.
    await removeInside(tempRoot, workDir);

    await this.notify(
      ready,
      Messages.previewReady({
        source: ready.sourceOwnerUsername ?? 'unknown',
        caption,
        code,
        previewUrl,
        expiresMinutes: Math.min(
          this.cfg.jobs.previewExpiryMinutes,
          this.cfg.jobs.codeExpiryMinutes,
        ),
        dryRun: this.d.publisher.dryRun,
      }),
      [`POST ${code}`, `CANCEL ${code}`],
    );
    if (
      this.cfg.messaging.sendPreviewAttachment &&
      (processed.outputProbe.sizeBytes ?? 0) <= VIDEO_DM_MAX_BYTES
    ) {
      try {
        await this.d.messenger.sendVideo(ready.senderId, previewUrl);
      } catch (err) {
        // The link above is the delivery mechanism; an attachment failure is logged, not faked.
        this.d.logger.warn(
          { jobId, code: errorCode(err) },
          'preview video attachment could not be sent',
        );
      }
    }
  }

  // ---------------------------------------------------------------- commands

  async executeCommand(senderId: string, cmd: Command): Promise<void> {
    if (cmd.type === 'HELP') return this.sendToSender(senderId, Messages.help());
    if (cmd.type === 'MALFORMED') return this.sendToSender(senderId, Messages.malformed(cmd.verb));
    const job = await this.d.repo.findByCodeForSender(cmd.code, senderId);
    if (!job) return this.sendToSender(senderId, Messages.unknownCode(cmd.code));
    switch (cmd.type) {
      case 'POST':
        return this.post(job);
      case 'CANCEL':
        return this.cancel(job);
      case 'STATUS':
        await this.notify(job, Messages.status(job, this.now()));
        return;
      case 'CAPTION':
        return this.setCaption(job, cmd.caption);
      case 'SOURCE':
        return this.confirmSource(job, cmd.username);
    }
  }

  private isExpired(job: JobRecord): boolean {
    return Boolean(job.codeExpiresAt && job.codeExpiresAt.getTime() <= this.now().getTime());
  }

  /** POST <code>: the only path that can start publishing. Idempotent under repeats. */
  async post(job: JobRecord, depth = 0): Promise<void> {
    const code = job.confirmationCode;
    switch (job.state) {
      case 'AWAITING_CONFIRMATION':
      case 'PUBLISH_FAILED': {
        if (job.state === 'PUBLISH_FAILED' && !job.publishRetryable) {
          await this.notify(
            job,
            Messages.publishFailed(code, job.error?.message ?? 'unknown error', false),
          );
          return;
        }
        if (this.isExpired(job)) {
          await this.expireJob(job);
          return;
        }
        let publishing: JobRecord;
        try {
          publishing = await this.d.repo.transition(job.jobId, 'PUBLISHING', {
            from: [job.state],
            set: { error: null },
            note: 'POST command',
          });
        } catch (err) {
          if (err instanceof StateConflictError && depth === 0) {
            const latest = await this.d.repo.findByJobId(job.jobId);
            if (latest) return this.post(latest, 1);
          }
          throw err;
        }
        await this.d.repo.update(job.jobId, {}, { inc: { publishAttempts: 1 } });
        await this.notify(publishing, Messages.publishing(code));
        this.d.publishRunner.enqueue(job.jobId, (signal) => this.runPublish(job.jobId, signal));
        return;
      }
      case 'PUBLISHING':
        await this.notify(job, Messages.alreadyPublishing(code));
        return;
      case 'PUBLISHED':
        await this.notify(
          job,
          Messages.alreadyPublished(code, job.publishedPermalink ?? null, job.dryRun),
        );
        return;
      case 'EXPIRED':
        await this.notify(job, Messages.expired(code));
        return;
      case 'CANCELLED':
        await this.notify(job, Messages.alreadyCancelled(code));
        return;
      default:
        await this.notify(job, Messages.notReadyToPublish(code, job.state));
    }
  }

  async runPublish(jobId: string, signal: AbortSignal): Promise<void> {
    const job = await this.d.repo.findByJobId(jobId);
    if (!job || job.state !== 'PUBLISHING') return;
    const code = job.confirmationCode;
    try {
      if (!job.r2Keys.processed)
        throw new PublishError('PREVIEW_MISSING', 'The processed video is no longer available', {
          safeToRetry: false,
          containerUnusable: true,
        });
      // Fresh URL for Meta to fetch; valid long enough for asynchronous processing.
      const videoUrl = await this.d.storage.getUrl(
        job.r2Keys.processed,
        this.cfg.publishing.publishUrlExpirySec,
      );
      const res = await this.d.publisher.publish({
        jobId,
        videoUrl,
        caption: job.finalCaption ?? '',
        shareToFeed: this.cfg.publishing.shareToFeed,
        existingContainerId: job.instagramContainerId ?? null,
        signal,
        onContainerCreated: async (containerId) => {
          await this.d.repo.update(
            jobId,
            { instagramContainerId: containerId },
            { expectState: ['PUBLISHING'] },
          );
        },
        onStatus: async (status) => {
          await this.d.repo.update(jobId, { containerStatus: status });
        },
      });
      const done = await this.d.repo.transition(jobId, 'PUBLISHED', {
        from: ['PUBLISHING'],
        set: {
          instagramContainerId: res.containerId,
          publishedMediaId: res.mediaId,
          publishedPermalink: res.permalink,
          containerStatus: res.containerStatus,
          dryRun: res.dryRun,
          error: null,
        },
        note: res.dryRun
          ? 'dry run'
          : res.alreadyPublished
            ? 'container was already published'
            : 'published',
      });
      await this.cleanupArtifacts(done);
      await this.notify(
        done,
        res.dryRun
          ? Messages.dryRunComplete(code, res.containerId)
          : Messages.published(res.permalink),
      );
    } catch (err) {
      if (signal.aborted) {
        // Shutdown mid-publish: stay in PUBLISHING; recovery resumes with the saved container.
        this.d.logger.warn({ jobId }, 'publish interrupted by shutdown; will resume on restart');
        return;
      }
      const pe =
        err instanceof PublishError
          ? err
          : new PublishError(errorCode(err, 'PUBLISH_FAILED'), errorMessage(err), {
              safeToRetry: false,
              containerUnusable: false,
              cause: err,
            });
      this.d.logger.error({ jobId, code: pe.code, safeToRetry: pe.safeToRetry }, 'publish failed');
      const set: Record<string, unknown> = {
        error: jobError(pe, 'PUBLISH_FAILED'),
        publishRetryable: pe.safeToRetry,
      };
      if (pe.containerUnusable) set.instagramContainerId = null;
      // PUBLISH_FAILED waits on the operator either way; don't let the sweep expire it right after this DM.
      set.codeExpiresAt = this.minutesFromNow(this.cfg.jobs.codeExpiryMinutes);
      const failed = await this.d.repo.transition(jobId, 'PUBLISH_FAILED', {
        from: ['PUBLISHING'],
        set,
      });
      await this.notify(
        failed,
        Messages.publishFailed(code, sanitizeText(pe.message, 200), pe.safeToRetry),
      );
    }
  }

  /** CANCEL <code>: stop work, delete R2 + local files. Idempotent. */
  async cancel(job: JobRecord, depth = 0): Promise<void> {
    const code = job.confirmationCode;
    if (job.state === 'CANCELLED')
      return void (await this.notify(job, Messages.alreadyCancelled(code)));
    if (job.state === 'PUBLISHING')
      return void (await this.notify(job, Messages.cannotCancelPublishing(code)));
    if (isTerminal(job.state))
      return void (await this.notify(job, Messages.status(job, this.now())));
    let cancelled: JobRecord;
    try {
      cancelled = await this.d.repo.transition(job.jobId, 'CANCELLED', { note: 'CANCEL command' });
    } catch (err) {
      // The job moved on between our read and the write — typically a POST won the race
      // and the job is now PUBLISHING, which the state machine reports as an illegal
      // transition rather than a conflict. Re-read and answer from the real state instead
      // of letting the error escape (the sender would otherwise get no reply at all).
      if (!(err instanceof StateConflictError || err instanceof IllegalTransitionError)) throw err;
      const latest = await this.d.repo.findByJobId(job.jobId);
      if (!latest) throw err;
      if (depth === 0) return this.cancel(latest, 1);
      this.d.logger.warn(
        { jobId: job.jobId, state: latest.state },
        'cancel lost a race twice; reporting current state',
      );
      return void (await this.notify(
        latest,
        latest.state === 'PUBLISHING'
          ? Messages.cannotCancelPublishing(code)
          : Messages.status(latest, this.now()),
      ));
    }
    this.d.processingRunner.abort(job.jobId);
    await this.cleanupArtifacts(cancelled);
    await this.notify(cancelled, Messages.cancelled(code));
  }

  async setCaption(job: JobRecord, caption: string): Promise<void> {
    const code = job.confirmationCode;
    const editable = ['AWAITING_CONFIRMATION', 'PUBLISH_FAILED'] as const;
    if (!(editable as readonly string[]).includes(job.state)) {
      return void (await this.notify(job, Messages.captionNotEditable(code, job.state)));
    }
    const problems = validateCaption(caption);
    if (problems.length) return void (await this.notify(job, Messages.captionRejected(problems)));
    const set: Record<string, unknown> = { finalCaption: caption, captionEdited: true };
    // A container carries its caption; a retry after editing must create a new one.
    if (job.state === 'PUBLISH_FAILED') set.instagramContainerId = null;
    const updated = await this.d.repo.update(job.jobId, set, { expectState: editable });
    if (!updated)
      return void (await this.notify(job, Messages.captionNotEditable(code, 'changing state')));
    await this.notify(updated, Messages.captionUpdated(code, caption));
  }

  async confirmSource(job: JobRecord, username: string): Promise<void> {
    const code = job.confirmationCode;
    if (!this.cfg.jobs.allowManualSourceConfirmation)
      return void (await this.notify(job, Messages.manualSourceDisabled()));
    if (job.state !== 'AWAITING_SOURCE_CONFIRMATION')
      return void (await this.notify(job, Messages.status(job, this.now())));
    if (this.isExpired(job)) return this.expireJob(job);
    const owner = normalizeUsername(username);
    if (!this.cfg.instagram.allowedSourceUsernames.has(owner)) {
      const rejected = await this.d.repo.transition(job.jobId, 'REJECTED', {
        from: ['AWAITING_SOURCE_CONFIRMATION'],
        set: {
          sourceOwnerUsername: owner,
          error: {
            code: 'SOURCE_NOT_ALLOWED',
            message: `@${owner} is not allowlisted`,
            at: this.now(),
          },
        },
      });
      await this.notify(rejected, Messages.sourceNotAllowed(owner));
      return;
    }
    const downloading = await this.d.repo.transition(job.jobId, 'DOWNLOADING', {
      from: ['AWAITING_SOURCE_CONFIRMATION'],
      set: { sourceOwnerUsername: owner, sourceVerifiedBy: 'manual', codeExpiresAt: null },
      note: `owner @${owner} confirmed manually by operator`,
    });
    await this.notify(downloading, Messages.sourceConfirmed(code, owner));
    this.d.processingRunner.enqueue(job.jobId, (signal) =>
      this.guard(job.jobId, () => this.runFromDownload(job.jobId, signal)),
    );
  }

  // ---------------------------------------------------------------- expiry & cleanup

  async expireJob(job: JobRecord, opts: { notify?: boolean } = {}): Promise<void> {
    let expired: JobRecord;
    try {
      expired = await this.d.repo.transition(job.jobId, 'EXPIRED', {
        from: WAITING_STATES,
        note: 'confirmation code expired',
      });
    } catch (err) {
      if (err instanceof StateConflictError) return;
      throw err;
    }
    await this.cleanupArtifacts(expired);
    if (opts.notify !== false)
      await this.notify(expired, Messages.expired(expired.confirmationCode));
  }

  /** Expire a PROCESSING_FAILED job and delete its files. Losing a race to the sweep or a CANCEL is fine. */
  private async retire(job: JobRecord): Promise<void> {
    try {
      const expired = await this.d.repo.transition(job.jobId, 'EXPIRED', {
        from: ['PROCESSING_FAILED'],
        note: 'superseded by a new share',
      });
      await this.cleanupArtifacts(expired);
    } catch (err) {
      if (!(err instanceof StateConflictError)) throw err;
    }
  }

  /**
   * Data-deletion request: delete every job of one sender or Reel owner, files first.
   * Keeps (and counts) a job that is publishing right now or whose files could not be
   * deleted yet, since its record holds the R2 keys; run it again later for those.
   */
  async forget(subject: DataSubject): Promise<{ deleted: number; kept: number }> {
    let deleted = 0;
    let kept = 0;
    for (const job of await this.d.repo.findBySubject(subject)) {
      try {
        if (!isTerminal(job.state)) {
          await this.d.repo.transition(job.jobId, 'CANCELLED', { note: 'data deletion request' });
          this.d.processingRunner.abort(job.jobId);
        }
      } catch (err) {
        if (!(err instanceof StateConflictError || err instanceof IllegalTransitionError))
          throw err;
        kept++;
        continue;
      }
      if (await this.cleanupArtifacts(job)) {
        await this.d.repo.delete(job.jobId);
        deleted++;
      } else kept++;
    }
    return { deleted, kept };
  }

  private async deleteRemote(job: JobRecord): Promise<void> {
    const keys = [job.r2Keys?.processed, job.r2Keys?.thumbnail, job.r2Keys?.original];
    if (keys.some(Boolean)) await this.d.storage.delete(keys);
  }

  /** Delete R2 objects and the local job directory; marks the job cleaned when everything succeeded. */
  async cleanupArtifacts(job: JobRecord): Promise<boolean> {
    let ok = true;
    try {
      await this.deleteRemote(job);
    } catch (err) {
      ok = false;
      this.d.logger.warn(
        { jobId: job.jobId, code: errorCode(err) },
        'R2 cleanup failed; will retry',
      );
    }
    try {
      await removeInside(this.cfg.jobs.tempDir, path.join(this.cfg.jobs.tempDir, job.jobId));
    } catch (err) {
      ok = false;
      this.d.logger.warn(
        { jobId: job.jobId, code: errorCode(err) },
        'local cleanup failed; will retry',
      );
    }
    if (ok) {
      await this.d.repo.update(job.jobId, {
        ...CLEAR_LOCAL_PATHS,
        ...(isTerminal(job.state) ? { cleanedUpAt: this.now() } : {}),
      });
    }
    return ok;
  }

  /** Called at startup: resume or fail jobs that were interrupted by a restart. */
  async recoverInterruptedJobs(): Promise<{ resumed: number; failed: number; publishing: number }> {
    let resumed = 0;
    let failed = 0;
    let publishing = 0;
    for (const job of await this.d.repo.findByStates(['RECEIVED'])) {
      if (this.d.processingRunner.enqueue(job.jobId, (s) => this.runPipeline(job.jobId, s)))
        resumed++;
    }
    for (const job of await this.d.repo.findByStates(
      IN_FLIGHT_STATES.filter((s) => s !== 'RECEIVED'),
    )) {
      if (this.d.processingRunner.isBusyWith(job.jobId)) continue;
      try {
        const f = await this.d.repo.transition(job.jobId, 'PROCESSING_FAILED', {
          set: {
            error: { code: 'INTERRUPTED', message: 'Interrupted by a restart', at: this.now() },
          },
        });
        await this.cleanupArtifacts(f);
        await this.notify(f, Messages.interrupted(f.confirmationCode));
        failed++;
      } catch (err) {
        this.d.logger.warn(
          { jobId: job.jobId, code: errorCode(err) },
          'could not mark interrupted job',
        );
      }
    }
    for (const job of await this.d.repo.findByStates(['PUBLISHING'])) {
      // Safe: the saved container ID is reused, and a PUBLISHED container is never re-published.
      if (this.d.publishRunner.enqueue(job.jobId, (s) => this.runPublish(job.jobId, s)))
        publishing++;
    }
    return { resumed, failed, publishing };
  }
}
