import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../../config/env.js';
import { errorCode } from '../../utils/errors.js';
import { removeInside } from '../../utils/fsSafe.js';
import type { Logger } from '../../utils/logger.js';
import type { JobRepository } from '../jobs/jobRepository.js';
import type { JobService } from '../jobs/jobService.js';
import type { ObjectStorage } from '../storage/objectStorage.js';

export interface CleanupReport {
  expired: number;
  recleaned: number;
  abandoned: number;
  orphanDirs: number;
  orphanObjects: number;
}

const UUID_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORPHAN_DIR_MIN_AGE_MS = 60 * 60_000;

/**
 * Periodic housekeeping (also runnable once via `npm run cleanup`):
 *  1. expire jobs whose confirmation code timed out (deletes their files, DMs the operator)
 *  2. retry cleanup for finished jobs whose files could not be deleted earlier
 *  3. expire failed jobs older than ABANDONED_JOB_HOURS
 *  4. delete temp directories and R2 objects that no active job owns
 */
export class CleanupService {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<CleanupReport> | null = null;

  constructor(
    private readonly d: {
      config: AppConfig;
      repo: JobRepository;
      jobs: JobService;
      storage: ObjectStorage;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  runOnce(): Promise<CleanupReport> {
    // Never overlap two sweeps.
    this.running ??= this.sweep().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async sweep(): Promise<CleanupReport> {
    const { repo, jobs, storage, logger, config } = this.d;
    const report: CleanupReport = {
      expired: 0,
      recleaned: 0,
      abandoned: 0,
      orphanDirs: 0,
      orphanObjects: 0,
    };
    const now = this.now();

    for (const job of await repo.findExpiredWaiting(now)) {
      await jobs.expireJob(job);
      report.expired++;
    }
    for (const job of await repo.findTerminalNeedingCleanup()) {
      if (await jobs.cleanupArtifacts(job)) report.recleaned++;
    }
    const abandonedBefore = new Date(now.getTime() - config.jobs.abandonedJobHours * 3600_000);
    for (const job of await repo.findAbandoned(abandonedBefore)) {
      try {
        const expired = await repo.transition(job.jobId, 'EXPIRED', {
          from: ['PROCESSING_FAILED'],
          note: 'abandoned',
        });
        await jobs.cleanupArtifacts(expired);
        report.abandoned++;
      } catch (err) {
        logger.debug({ jobId: job.jobId, code: errorCode(err) }, 'abandoned job changed state');
      }
    }

    const active = await repo.activeJobIds();
    const tempRoot = config.jobs.tempDir;
    const entries = await fs.readdir(tempRoot, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || !UUID_DIR.test(e.name) || active.has(e.name)) continue;
      const dir = path.join(tempRoot, e.name);
      const stat = await fs.stat(dir).catch(() => null);
      if (!stat || now.getTime() - stat.mtimeMs < ORPHAN_DIR_MIN_AGE_MS) continue;
      await removeInside(tempRoot, dir);
      report.orphanDirs++;
    }

    if (storage.configured) {
      try {
        const old = await storage.listOlderThan(abandonedBefore);
        const orphans = old.filter((key) => {
          const jobId = /\/jobs\/([0-9a-f-]{36})\//.exec(key)?.[1];
          return jobId !== undefined && !active.has(jobId);
        });
        report.orphanObjects = await storage.delete(orphans);
      } catch (err) {
        logger.warn({ code: errorCode(err) }, 'R2 orphan sweep failed');
      }
    }

    if (Object.values(report).some((n) => n > 0)) logger.info(report, 'cleanup sweep');
    return report;
  }

  start(intervalMs = this.d.config.jobs.cleanupIntervalMs): void {
    this.stop();
    this.timer = setInterval(() => {
      this.runOnce().catch((err: unknown) =>
        this.d.logger.error({ code: errorCode(err) }, 'cleanup sweep failed'),
      );
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
