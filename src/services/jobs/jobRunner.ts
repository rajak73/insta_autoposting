import { errorMessage } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';
import { sanitizeText } from '../../utils/redact.js';

type Task = (signal: AbortSignal) => Promise<void>;

interface Queued {
  jobId: string;
  task: Task;
  controller: AbortController;
}

/**
 * Minimal in-process work queue (no Redis/paid queue needed for a single user).
 * Tasks are keyed by job ID so they can be aborted (CANCEL) and so graceful shutdown
 * can wait for in-flight work. Durable state lives in MongoDB; interrupted jobs are
 * recovered on startup.
 */
export class JobRunner {
  private readonly queue: Queued[] = [];
  private readonly running = new Map<string, Queued>();
  private idleWaiters: (() => void)[] = [];
  private accepting = true;

  constructor(
    private readonly name: string,
    private readonly concurrency: number,
    private readonly logger: Logger,
  ) {}

  enqueue(jobId: string, task: Task): boolean {
    if (!this.accepting) {
      this.logger.warn({ jobId, runner: this.name }, 'runner is shutting down; task not accepted');
      return false;
    }
    if (this.running.has(jobId) || this.queue.some((q) => q.jobId === jobId)) return false;
    this.queue.push({ jobId, task, controller: new AbortController() });
    this.pump();
    return true;
  }

  /** Abort a queued or running task (e.g. on CANCEL). */
  abort(jobId: string): void {
    const idx = this.queue.findIndex((q) => q.jobId === jobId);
    if (idx >= 0) this.queue.splice(idx, 1)[0]!.controller.abort();
    this.running.get(jobId)?.controller.abort();
    this.notifyIdle();
  }

  get size(): number {
    return this.queue.length + this.running.size;
  }

  isBusyWith(jobId: string): boolean {
    return this.running.has(jobId) || this.queue.some((q) => q.jobId === jobId);
  }

  whenIdle(): Promise<void> {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Stop accepting work, wait up to `timeoutMs` for running tasks, then abort the rest. */
  async shutdown(timeoutMs: number): Promise<void> {
    this.accepting = false;
    for (const q of this.queue.splice(0)) q.controller.abort();
    const timer = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), timeoutMs).unref());
    if ((await Promise.race([this.whenIdle().then(() => 'idle' as const), timer])) === 'timeout') {
      for (const r of this.running.values()) r.controller.abort();
      this.logger.warn(
        { runner: this.name, aborted: this.running.size },
        'shutdown timeout: aborted running tasks',
      );
    }
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.running.set(item.jobId, item);
      void item
        .task(item.controller.signal)
        .catch((err: unknown) => {
          this.logger.error(
            { jobId: item.jobId, runner: this.name, msg: sanitizeText(errorMessage(err)) },
            'unhandled task error',
          );
        })
        .finally(() => {
          this.running.delete(item.jobId);
          this.pump();
          this.notifyIdle();
        });
    }
  }

  private notifyIdle(): void {
    if (this.size > 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }
}
