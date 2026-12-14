import { describe, expect, it, vi } from 'vitest';
import type { JobRecord } from '../../src/models/Job.js';
import { JobService, type JobServiceDeps } from '../../src/services/jobs/jobService.js';
import { IllegalTransitionError, StateConflictError } from '../../src/utils/errors.js';
import { createSilentLogger } from '../../src/utils/logger.js';

const CODE = '4821';

function job(state: JobRecord['state']): JobRecord {
  return { jobId: 'job-1', senderId: 'sender-1', confirmationCode: CODE, state } as JobRecord;
}

/** JobService with just enough fakes for cancel(): the repo is scripted per test. */
function serviceWith(repo: {
  transition: (...args: unknown[]) => Promise<JobRecord>;
  findByJobId: () => Promise<JobRecord | null>;
}) {
  const sent: string[] = [];
  const deps = {
    config: {},
    repo: { ...repo, update: vi.fn(async () => null) },
    messenger: {
      sendText: vi.fn(async (_to: string, text: string) => {
        sent.push(text);
        return { status: 'sent' };
      }),
    },
    processingRunner: { abort: vi.fn() },
    publishRunner: { abort: vi.fn() },
    logger: createSilentLogger(),
  } as unknown as JobServiceDeps;
  return { service: new JobService(deps), sent, deps };
}

describe('JobService.cancel racing a POST', () => {
  it('replies "cannot cancel" instead of throwing when the job became PUBLISHING', async () => {
    const { service, sent } = serviceWith({
      // CANCEL read AWAITING_CONFIRMATION, but POST moved the job on before the write.
      transition: async () => {
        throw new IllegalTransitionError('PUBLISHING', 'CANCELLED');
      },
      findByJobId: async () => job('PUBLISHING'),
    });

    await expect(service.cancel(job('AWAITING_CONFIRMATION'))).resolves.toBeUndefined();
    expect(sent).toEqual([`${CODE} is being published right now and can no longer be cancelled.`]);
  });

  it('still retries once on a plain state conflict and cancels', async () => {
    let calls = 0;
    const { service, sent, deps } = serviceWith({
      transition: async () => {
        calls++;
        if (calls === 1) throw new StateConflictError('job-1', [], 'DOWNLOADING');
        return job('CANCELLED');
      },
      findByJobId: async () => job('PROCESSING'),
    });
    // cleanupArtifacts touches storage and disk; not what this test is about.
    vi.spyOn(service, 'cleanupArtifacts').mockResolvedValue(true);

    await service.cancel(job('DOWNLOADING'));
    expect(calls).toBe(2);
    expect(deps.processingRunner.abort).toHaveBeenCalledWith('job-1');
    expect(sent).toEqual([`Cancelled ${CODE}. Temporary files deleted.`]);
  });

  it('answers with the current state if the race is lost twice', async () => {
    const { service, sent } = serviceWith({
      transition: async () => {
        throw new StateConflictError('job-1', [], 'PROCESSING');
      },
      findByJobId: async () => job('PROCESSING'),
    });

    await expect(service.cancel(job('DOWNLOADING'))).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it('rethrows unrelated errors', async () => {
    const { service } = serviceWith({
      transition: async () => {
        throw new Error('database down');
      },
      findByJobId: async () => job('PROCESSING'),
    });

    await expect(service.cancel(job('DOWNLOADING'))).rejects.toThrow('database down');
  });
});
