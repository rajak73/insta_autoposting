import { describe, expect, it } from 'vitest';
import { JobRepository } from '../../src/services/jobs/jobRepository.js';
import { IllegalTransitionError, StateConflictError } from '../../src/utils/errors.js';
import { useTestDatabase } from '../helpers/mongo.js';

useTestDatabase();

const repo = new JobRepository(4);

function newJob(mid = 'mid-1') {
  return repo.create({
    senderId: '1234567890123456',
    sourceKind: 'ig_reel',
    originalMessageId: mid,
    sourceReelId: '18000000000000001',
    dryRun: true,
  });
}

describe('JobRepository', () => {
  it('creates a job in RECEIVED with a 4-digit code and history', async () => {
    const { job, created } = await newJob();
    expect(created).toBe(true);
    expect(job.state).toBe('RECEIVED');
    expect(job.confirmationCode).toMatch(/^\d{4}$/);
    expect(job.stateHistory).toHaveLength(1);
    expect(job.codeActive).toBe(true);
  });

  it('is idempotent on originalMessageId (duplicate webhook → same job)', async () => {
    const a = await newJob('mid-dup');
    const b = await newJob('mid-dup');
    expect(b.created).toBe(false);
    expect(b.job.jobId).toBe(a.job.jobId);
  });

  it('keeps active confirmation codes unique', async () => {
    const small = new JobRepository(4);
    const codes = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const { job } = await small.create({
        senderId: '1',
        sourceKind: 'url',
        originalMessageId: `m${i}`,
        dryRun: true,
      });
      codes.add(job.confirmationCode);
    }
    expect(codes.size).toBe(30);
  });

  it('applies legal transitions and records history', async () => {
    const { job } = await newJob();
    const v = await repo.transition(job.jobId, 'VALIDATING');
    expect(v.state).toBe('VALIDATING');
    const d = await repo.transition(v.jobId, 'DOWNLOADING', { note: 'source verified' });
    expect(d.stateHistory.map((h) => `${h.from}->${h.to}`)).toEqual([
      'null->RECEIVED',
      'RECEIVED->VALIDATING',
      'VALIDATING->DOWNLOADING',
    ]);
  });

  it('refuses illegal transitions', async () => {
    const { job } = await newJob();
    await expect(repo.transition(job.jobId, 'PUBLISHED')).rejects.toBeInstanceOf(
      IllegalTransitionError,
    );
    await expect(
      repo.transition(job.jobId, 'VALIDATING', { from: ['AWAITING_CONFIRMATION'] }),
    ).rejects.toBeInstanceOf(IllegalTransitionError);
  });

  it('refuses when the job is not in the expected source state', async () => {
    const { job } = await newJob();
    await expect(
      repo.transition(job.jobId, 'CANCELLED', { from: ['AWAITING_CONFIRMATION'] }),
    ).rejects.toBeInstanceOf(StateConflictError);
  });

  it('allows exactly one of many concurrent PUBLISHING transitions', async () => {
    const { job } = await newJob();
    for (const s of [
      'VALIDATING',
      'DOWNLOADING',
      'PROCESSING',
      'UPLOADING_PREVIEW',
      'AWAITING_CONFIRMATION',
    ] as const) {
      await repo.transition(job.jobId, s);
    }
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        repo.transition(job.jobId, 'PUBLISHING', { from: ['AWAITING_CONFIRMATION'] }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(9);
  });

  it('releases the confirmation code when the job becomes terminal', async () => {
    const { job } = await newJob();
    const cancelled = await repo.transition(job.jobId, 'CANCELLED');
    expect(cancelled.codeActive).toBe(false);
    expect(cancelled.cancelledAt).toBeInstanceOf(Date);
  });

  it('finds jobs by code only for the owning sender', async () => {
    const { job } = await newJob();
    expect(await repo.findByCodeForSender(job.confirmationCode, '1234567890123456')).not.toBeNull();
    expect(await repo.findByCodeForSender(job.confirmationCode, '42')).toBeNull();
  });

  it('never returns the signed attachment URL unless explicitly requested', async () => {
    const { job } = await repo.create({
      senderId: '1',
      sourceKind: 'ig_reel',
      originalMessageId: 'mid-secret',
      sourceAttachmentUrl: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1&signature=abc',
      dryRun: true,
    });
    const plain = await repo.findByJobId(job.jobId);
    expect(plain?.sourceAttachmentUrl).toBeUndefined();
    const full = await repo.findByJobId(job.jobId, { withSecrets: true });
    expect(full?.sourceAttachmentUrl).toContain('lookaside.fbsbx.com');
  });

  it('update with expectState only writes in those states', async () => {
    const { job } = await newJob();
    expect(
      await repo.update(job.jobId, { finalCaption: 'x' }, { expectState: ['PUBLISHED'] }),
    ).toBeNull();
    const ok = await repo.update(job.jobId, { finalCaption: 'y' }, { expectState: ['RECEIVED'] });
    expect(ok?.finalCaption).toBe('y');
  });
});
