import { IllegalTransitionError } from '../../utils/errors.js';

/**
 * Job lifecycle. Two states extend the original specification:
 *  - AWAITING_SOURCE_CONFIRMATION: the Reel owner could not be resolved automatically and
 *    ALLOW_MANUAL_SOURCE_CONFIRMATION=true, so the operator must reply `SOURCE <code> @user`
 *    (the username is still checked against ALLOWED_SOURCE_USERNAMES).
 *  - REJECTED: the source account is not allowlisted or could not be verified. Nothing is
 *    downloaded for rejected jobs.
 */
export const JOB_STATES = [
  'RECEIVED',
  'VALIDATING',
  'AWAITING_SOURCE_CONFIRMATION',
  'DOWNLOADING',
  'PROCESSING',
  'UPLOADING_PREVIEW',
  'AWAITING_CONFIRMATION',
  'PUBLISHING',
  'PUBLISHED',
  'DOWNLOAD_FAILED',
  'PROCESSING_FAILED',
  'PUBLISH_FAILED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
] as const;

export type JobState = (typeof JOB_STATES)[number];

const T: Record<JobState, readonly JobState[]> = {
  RECEIVED: ['VALIDATING', 'CANCELLED', 'PROCESSING_FAILED'],
  VALIDATING: [
    'DOWNLOADING',
    'AWAITING_SOURCE_CONFIRMATION',
    'REJECTED',
    'CANCELLED',
    'PROCESSING_FAILED',
  ],
  AWAITING_SOURCE_CONFIRMATION: ['DOWNLOADING', 'REJECTED', 'CANCELLED', 'EXPIRED'],
  DOWNLOADING: ['PROCESSING', 'DOWNLOAD_FAILED', 'REJECTED', 'CANCELLED', 'PROCESSING_FAILED'],
  // After a failed download the operator may send the original MP4, which restarts downloading.
  DOWNLOAD_FAILED: ['DOWNLOADING', 'CANCELLED', 'EXPIRED'],
  PROCESSING: ['UPLOADING_PREVIEW', 'PROCESSING_FAILED', 'CANCELLED'],
  PROCESSING_FAILED: ['CANCELLED', 'EXPIRED'],
  UPLOADING_PREVIEW: ['AWAITING_CONFIRMATION', 'PROCESSING_FAILED', 'CANCELLED'],
  AWAITING_CONFIRMATION: ['PUBLISHING', 'CANCELLED', 'EXPIRED'],
  // PUBLISHING cannot be cancelled: the media_publish call may already be in flight.
  PUBLISHING: ['PUBLISHED', 'PUBLISH_FAILED'],
  // A retry is only permitted when the failure is known not to have published anything.
  PUBLISH_FAILED: ['PUBLISHING', 'CANCELLED', 'EXPIRED'],
  PUBLISHED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export const TERMINAL_STATES: ReadonlySet<JobState> = new Set(
  JOB_STATES.filter((s) => T[s].length === 0),
);

/** States in which the pipeline is actively working on the job. */
export const IN_FLIGHT_STATES: readonly JobState[] = [
  'RECEIVED',
  'VALIDATING',
  'DOWNLOADING',
  'PROCESSING',
  'UPLOADING_PREVIEW',
];

/** States that wait on the operator and therefore carry an expiring confirmation code. */
export const WAITING_STATES: readonly JobState[] = [
  'AWAITING_SOURCE_CONFIRMATION',
  'AWAITING_CONFIRMATION',
  'DOWNLOAD_FAILED',
  'PUBLISH_FAILED',
];

/** Non-terminal states: a job here "owns" its confirmation code and may hold files. */
export const ACTIVE_STATES: readonly JobState[] = JOB_STATES.filter((s) => !TERMINAL_STATES.has(s));

export function allowedTransitions(from: JobState): readonly JobState[] {
  return T[from];
}

export function canTransition(from: JobState, to: JobState): boolean {
  return T[from].includes(to);
}

export function assertTransition(from: JobState, to: JobState): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

/** Every state that may legally move to `to` — used to build atomic compare-and-set filters. */
export function statesThatCanReach(to: JobState): JobState[] {
  return JOB_STATES.filter((s) => T[s].includes(to));
}

export function isTerminal(state: JobState): boolean {
  return TERMINAL_STATES.has(state);
}

export function isCancellable(state: JobState): boolean {
  return canTransition(state, 'CANCELLED');
}
