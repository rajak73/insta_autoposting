/**
 * Application error with a stable machine-readable code. `message` must never
 * contain secrets: it may be stored on jobs, logged and sent back in DMs.
 */
export class AppError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: string,
    message: string,
    opts: { retryable?: boolean; cause?: unknown; details?: Record<string, unknown> } = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'AppError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
  }
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Thrown when a job was moved to another state concurrently (e.g. CANCEL during processing). */
export class StateConflictError extends AppError {
  constructor(jobId: string, expected: readonly string[], actual: string | undefined) {
    super(
      'STATE_CONFLICT',
      `Job ${jobId} expected state ${expected.join('|')} but was ${actual ?? 'missing'}`,
    );
    this.name = 'StateConflictError';
  }
}

export class IllegalTransitionError extends AppError {
  constructor(from: string, to: string) {
    super('ILLEGAL_TRANSITION', `Illegal job state transition ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export function errorCode(err: unknown, fallback = 'INTERNAL_ERROR'): string {
  return err instanceof AppError ? err.code : fallback;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'Unknown error';
}
