import type { UpdateQuery } from 'mongoose';
import { JobModel, type JobRecord, type SourceKind } from '../../models/Job.js';
import { generateConfirmationCode, generateJobId } from '../../utils/codes.js';
import { AppError, StateConflictError } from '../../utils/errors.js';
import {
  ACTIVE_STATES,
  assertTransition,
  isTerminal,
  WAITING_STATES,
  type JobState,
} from './stateMachine.js';

export interface NewJobInput {
  senderId: string;
  sourceKind: SourceKind;
  originalMessageId: string;
  sourceReelUrl?: string | null;
  sourceAttachmentUrl?: string | null;
  sourceReelId?: string | null;
  sourceShortcode?: string | null;
  originalCaption?: string | null;
  dryRun: boolean;
}

export interface TransitionOptions {
  /** Restrict the transition to these current states (all must legally reach `to`). */
  from?: readonly JobState[];
  set?: Partial<Record<string, unknown>>;
  unset?: string[];
  note?: string;
}

/** The person a data-deletion request is about: the DM sender or the shared Reel's owner. */
export type DataSubject = { senderId: string } | { sourceOwnerUsername: string };

const DUPLICATE_KEY = 11000;
const MAX_CAS_RETRIES = 5;

function isDuplicateKeyError(err: unknown): err is { code: number; keyPattern?: object } {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === DUPLICATE_KEY
  );
}

/**
 * Persistence for jobs. Every state change goes through `transition`, an atomic
 * compare-and-set on the current state, so concurrent webhooks / commands can never
 * both win (e.g. two `POST 4821` messages → exactly one PUBLISHING transition).
 */
export class JobRepository {
  constructor(private readonly codeLength: number) {}

  /**
   * Create a job, generating a confirmation code unique among active jobs.
   * Idempotent on `originalMessageId`: a duplicate webhook returns the existing job.
   */
  async create(input: NewJobInput): Promise<{ job: JobRecord; created: boolean }> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const now = new Date();
      try {
        const doc = await JobModel.create({
          ...input,
          jobId: generateJobId(),
          state: 'RECEIVED',
          confirmationCode: generateConfirmationCode(this.codeLength),
          codeActive: true,
          stateHistory: [{ from: null, to: 'RECEIVED', at: now, note: input.sourceKind }],
        });
        return { job: doc.toObject(), created: true };
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
        const pattern = JSON.stringify(err.keyPattern ?? {});
        if (pattern.includes('originalMessageId')) {
          const existing = await this.findByMessageId(input.originalMessageId);
          if (existing) return { job: existing, created: false };
        }
        // Otherwise the random code collided with an active job: try another.
      }
    }
    throw new AppError('CODE_SPACE_EXHAUSTED', 'Could not allocate a unique confirmation code');
  }

  async findByJobId(
    jobId: string,
    opts: { withSecrets?: boolean } = {},
  ): Promise<JobRecord | null> {
    const q = JobModel.findOne({ jobId });
    if (opts.withSecrets) q.select('+sourceAttachmentUrl');
    return q.lean<JobRecord>().exec();
  }

  async findByMessageId(messageId: string): Promise<JobRecord | null> {
    return JobModel.findOne({ originalMessageId: messageId }).lean<JobRecord>().exec();
  }

  /** Most recent job with this code that belongs to this sender (codes never leak across senders). */
  async findByCodeForSender(code: string, senderId: string): Promise<JobRecord | null> {
    return JobModel.findOne({ confirmationCode: code, senderId })
      .sort({ codeActive: -1, createdAt: -1 })
      .lean<JobRecord>()
      .exec();
  }

  /** An active (non-terminal) job for the same Reel, used to deduplicate re-shares. */
  async findActiveForReel(ref: {
    reelId?: string | null;
    shortcode?: string | null;
  }): Promise<JobRecord | null> {
    const or = [
      ...(ref.reelId ? [{ sourceReelId: ref.reelId }] : []),
      ...(ref.shortcode ? [{ sourceShortcode: ref.shortcode }] : []),
    ];
    if (or.length === 0) return null;
    return JobModel.findOne({ $or: or, state: { $in: ACTIVE_STATES } })
      .sort({ createdAt: -1 })
      .lean<JobRecord>()
      .exec();
  }

  async findPublishedForReel(ref: {
    reelId?: string | null;
    shortcode?: string | null;
  }): Promise<JobRecord | null> {
    const or = [
      ...(ref.reelId ? [{ sourceReelId: ref.reelId }] : []),
      ...(ref.shortcode ? [{ sourceShortcode: ref.shortcode }] : []),
    ];
    if (or.length === 0) return null;
    return JobModel.findOne({ $or: or, state: 'PUBLISHED', dryRun: false })
      .sort({ createdAt: -1 })
      .lean<JobRecord>()
      .exec();
  }

  /** Latest job of this sender waiting for the original MP4 (download failed, code valid). */
  async findAwaitingMp4(senderId: string, now = new Date()): Promise<JobRecord | null> {
    return JobModel.findOne({
      senderId,
      state: 'DOWNLOAD_FAILED',
      codeExpiresAt: { $gt: now },
    })
      .sort({ updatedAt: -1 })
      .lean<JobRecord>()
      .exec();
  }

  async findByStates(states: readonly JobState[], limit = 100): Promise<JobRecord[]> {
    return JobModel.find({ state: { $in: states } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean<JobRecord[]>()
      .exec();
  }

  /** Waiting jobs whose confirmation code has expired. */
  async findExpiredWaiting(now = new Date(), limit = 100): Promise<JobRecord[]> {
    return JobModel.find({ state: { $in: WAITING_STATES }, codeExpiresAt: { $lte: now } })
      .limit(limit)
      .lean<JobRecord[]>()
      .exec();
  }

  /** Terminal jobs that still reference local or R2 files (cleanup previously failed). */
  async findTerminalNeedingCleanup(limit = 100): Promise<JobRecord[]> {
    return JobModel.find({
      state: { $in: ['PUBLISHED', 'CANCELLED', 'EXPIRED', 'REJECTED'] },
      cleanedUpAt: null,
    })
      .limit(limit)
      .lean<JobRecord[]>()
      .exec();
  }

  /** Jobs not updated for `olderThan` that are stuck in a non-waiting, non-terminal state. */
  async findAbandoned(olderThan: Date, limit = 100): Promise<JobRecord[]> {
    return JobModel.find({
      state: { $in: ['PROCESSING_FAILED'] },
      updatedAt: { $lte: olderThan },
      cleanedUpAt: null,
    })
      .limit(limit)
      .lean<JobRecord[]>()
      .exec();
  }

  async findBySubject(subject: DataSubject): Promise<JobRecord[]> {
    return JobModel.find(subject).lean<JobRecord[]>().exec();
  }

  async delete(jobId: string): Promise<void> {
    await JobModel.deleteOne({ jobId }).exec();
  }

  async listRecent(limit = 20): Promise<JobRecord[]> {
    return JobModel.find().sort({ createdAt: -1 }).limit(limit).lean<JobRecord[]>().exec();
  }

  async activeJobIds(): Promise<Set<string>> {
    const docs = await JobModel.find({ state: { $in: ACTIVE_STATES } }, { jobId: 1 })
      .lean<{ jobId: string }[]>()
      .exec();
    return new Set(docs.map((d) => d.jobId));
  }

  /**
   * Atomically move a job to `to`. Reads the current state, validates the transition
   * against the state machine, then updates only if the state is still unchanged.
   * Throws StateConflictError if the job is (or concurrently became) in a state from
   * which the transition is not permitted.
   */
  async transition(jobId: string, to: JobState, opts: TransitionOptions = {}): Promise<JobRecord> {
    for (const f of opts.from ?? []) assertTransition(f, to);

    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const current = await JobModel.findOne({ jobId }, { state: 1 }).lean<{ state: JobState }>();
      if (!current) throw new StateConflictError(jobId, opts.from ?? [], undefined);
      const from = current.state;
      if (opts.from && !opts.from.includes(from)) {
        throw new StateConflictError(jobId, opts.from, from);
      }
      assertTransition(from, to);

      const now = new Date();
      const set: Record<string, unknown> = { ...(opts.set ?? {}), state: to };
      if (isTerminal(to)) set.codeActive = false;
      if (to === 'CANCELLED') set.cancelledAt = now;
      if (to === 'PUBLISHED') set.publishedAt = now;

      const update: UpdateQuery<JobRecord> = {
        $set: set,
        $push: { stateHistory: { from, to, at: now, note: opts.note ?? null } },
      };
      if (opts.unset?.length) {
        update.$unset = Object.fromEntries(opts.unset.map((k) => [k, 1]));
      }
      const updated = await JobModel.findOneAndUpdate({ jobId, state: from }, update, {
        returnDocument: 'after',
      })
        .lean<JobRecord>()
        .exec();
      if (updated) return updated;
      // The state changed between read and write — re-read and re-validate.
    }
    const latest = await JobModel.findOne({ jobId }, { state: 1 }).lean<{ state: JobState }>();
    throw new StateConflictError(jobId, opts.from ?? [], latest?.state);
  }

  /**
   * Update non-state fields. With `expectState`, the write only applies while the job
   * is still in one of those states (returns null otherwise).
   */
  async update(
    jobId: string,
    set: Partial<Record<string, unknown>>,
    opts: {
      expectState?: readonly JobState[];
      push?: Record<string, unknown>;
      inc?: Record<string, number>;
    } = {},
  ): Promise<JobRecord | null> {
    const filter: Record<string, unknown> = { jobId };
    if (opts.expectState) filter.state = { $in: opts.expectState };
    const update: UpdateQuery<JobRecord> = { $set: set };
    if (opts.push) update.$push = opts.push;
    if (opts.inc) update.$inc = opts.inc;
    return JobModel.findOneAndUpdate(filter, update, { returnDocument: 'after' })
      .lean<JobRecord>()
      .exec();
  }

  async ensureIndexes(): Promise<void> {
    await JobModel.syncIndexes();
  }
}
