import mongoose, { Schema, type Model } from 'mongoose';
import { JOB_STATES, type JobState } from '../services/jobs/stateMachine.js';

export const SOURCE_KINDS = [
  'ig_reel',
  'reel',
  'ig_post',
  'share',
  'video',
  'url',
  'admin_api',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface StateHistoryEntry {
  from: JobState | null;
  to: JobState;
  at: Date;
  note?: string | null;
}

export interface DownloadAttempt {
  adapter: string;
  ok: boolean;
  errorCode?: string | null;
  message?: string | null;
  at: Date;
}

export interface MediaInfo {
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  hasAudio?: boolean | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
  sizeBytes?: number | null;
}

export interface JobError {
  code: string;
  message: string;
  at: Date;
}

export interface DmStatus {
  status: 'sent' | 'failed' | 'skipped_dry_run';
  at: Date;
  error?: string | null;
}

/** Plain shape of a job document (what `.lean()` returns). */
export interface JobRecord {
  jobId: string;
  state: JobState;
  confirmationCode: string;
  /** True while the job is non-terminal; a partial unique index keeps active codes unique. */
  codeActive: boolean;
  codeExpiresAt?: Date | null;
  senderId: string;
  sourceKind: SourceKind;
  /** Canonical permalink (https://www.instagram.com/reel/<shortcode>/) when known. */
  sourceReelUrl?: string | null;
  /** Meta CDN URL from the webhook. Contains signed query params: never logged or returned. */
  sourceAttachmentUrl?: string | null;
  sourceReelId?: string | null;
  sourceShortcode?: string | null;
  sourceOwnerUsername?: string | null;
  sourceVerifiedBy?: string | null;
  originalMessageId: string;
  relatedMessageIds: string[];
  originalCaption?: string | null;
  finalCaption?: string | null;
  captionEdited: boolean;
  downloaderUsed?: string | null;
  downloadAttempts: DownloadAttempt[];
  sourceMedia?: MediaInfo | null;
  outputMedia?: MediaInfo | null;
  localPaths: {
    workDir?: string | null;
    source?: string | null;
    processed?: string | null;
    thumbnail?: string | null;
  };
  r2Keys: {
    original?: string | null;
    processed?: string | null;
    thumbnail?: string | null;
  };
  previewUrlExpiresAt?: Date | null;
  instagramContainerId?: string | null;
  containerStatus?: string | null;
  publishedMediaId?: string | null;
  publishedPermalink?: string | null;
  /** Only true when a publish failure is known not to have published anything. */
  publishRetryable: boolean;
  publishAttempts: number;
  dryRun: boolean;
  error?: JobError | null;
  lastDm?: DmStatus | null;
  stateHistory: StateHistoryEntry[];
  publishedAt?: Date | null;
  cancelledAt?: Date | null;
  cleanedUpAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const MediaInfoSchema = new Schema<MediaInfo>(
  {
    durationSec: Number,
    width: Number,
    height: Number,
    fps: Number,
    hasAudio: Boolean,
    videoCodec: String,
    audioCodec: String,
    sizeBytes: Number,
  },
  { _id: false },
);

const JobSchema = new Schema<JobRecord>(
  {
    jobId: { type: String, required: true, unique: true },
    state: { type: String, enum: JOB_STATES, required: true, default: 'RECEIVED' },
    confirmationCode: { type: String, required: true, match: /^\d{4,8}$/ },
    codeActive: { type: Boolean, required: true, default: true },
    codeExpiresAt: { type: Date, default: null },
    senderId: { type: String, required: true },
    sourceKind: { type: String, required: true },
    sourceReelUrl: { type: String, default: null },
    sourceAttachmentUrl: { type: String, default: null, select: false },
    sourceReelId: { type: String, default: null },
    sourceShortcode: { type: String, default: null },
    sourceOwnerUsername: { type: String, default: null },
    sourceVerifiedBy: { type: String, default: null },
    originalMessageId: { type: String, required: true, unique: true },
    relatedMessageIds: { type: [String], default: [] },
    originalCaption: { type: String, default: null, maxlength: 5000 },
    finalCaption: { type: String, default: null, maxlength: 2200 },
    captionEdited: { type: Boolean, default: false },
    downloaderUsed: { type: String, default: null },
    downloadAttempts: {
      type: [
        new Schema<DownloadAttempt>(
          { adapter: String, ok: Boolean, errorCode: String, message: String, at: Date },
          { _id: false },
        ),
      ],
      default: [],
    },
    sourceMedia: { type: MediaInfoSchema, default: null },
    outputMedia: { type: MediaInfoSchema, default: null },
    localPaths: {
      workDir: { type: String, default: null },
      source: { type: String, default: null },
      processed: { type: String, default: null },
      thumbnail: { type: String, default: null },
    },
    r2Keys: {
      original: { type: String, default: null },
      processed: { type: String, default: null },
      thumbnail: { type: String, default: null },
    },
    previewUrlExpiresAt: { type: Date, default: null },
    instagramContainerId: { type: String, default: null },
    containerStatus: { type: String, default: null },
    publishedMediaId: { type: String, default: null },
    publishedPermalink: { type: String, default: null },
    publishRetryable: { type: Boolean, default: false },
    publishAttempts: { type: Number, default: 0 },
    dryRun: { type: Boolean, default: true },
    error: {
      type: new Schema<JobError>({ code: String, message: String, at: Date }, { _id: false }),
      default: null,
    },
    lastDm: {
      type: new Schema<DmStatus>({ status: String, at: Date, error: String }, { _id: false }),
      default: null,
    },
    stateHistory: {
      type: [
        new Schema<StateHistoryEntry>(
          { from: String, to: String, at: Date, note: String },
          { _id: false },
        ),
      ],
      default: [],
    },
    publishedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cleanedUpAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

// A confirmation code is unique among active jobs only; terminal jobs release it.
JobSchema.index(
  { confirmationCode: 1 },
  { unique: true, partialFilterExpression: { codeActive: true }, name: 'active_code_unique' },
);
JobSchema.index({ senderId: 1, confirmationCode: 1, createdAt: -1 });
JobSchema.index({ sourceReelId: 1, state: 1 });
JobSchema.index({ sourceShortcode: 1, state: 1 });
JobSchema.index({ state: 1, codeExpiresAt: 1 });
JobSchema.index({ state: 1, updatedAt: 1 });

export const JobModel: Model<JobRecord> =
  (mongoose.models.Job as Model<JobRecord> | undefined) ??
  mongoose.model<JobRecord>('Job', JobSchema);
