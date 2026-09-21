import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Container } from '../container.js';
import type { JobRecord } from '../models/Job.js';
import { parseInstagramPermalink } from '../utils/instagramUrls.js';

/** API view of a job: no signed URLs, no local paths. */
export function publicJob(job: JobRecord) {
  return {
    jobId: job.jobId,
    code: job.confirmationCode,
    state: job.state,
    dryRun: job.dryRun,
    sourceKind: job.sourceKind,
    sourceReelUrl: job.sourceReelUrl ?? null,
    sourceReelId: job.sourceReelId ?? null,
    sourceOwnerUsername: job.sourceOwnerUsername ?? null,
    sourceVerifiedBy: job.sourceVerifiedBy ?? null,
    originalCaption: job.originalCaption ?? null,
    finalCaption: job.finalCaption ?? null,
    downloaderUsed: job.downloaderUsed ?? null,
    downloadAttempts: job.downloadAttempts,
    sourceMedia: job.sourceMedia ?? null,
    outputMedia: job.outputMedia ?? null,
    r2Keys: job.r2Keys,
    codeExpiresAt: job.codeExpiresAt ?? null,
    instagramContainerId: job.instagramContainerId ?? null,
    containerStatus: job.containerStatus ?? null,
    publishedMediaId: job.publishedMediaId ?? null,
    publishedPermalink: job.publishedPermalink ?? null,
    publishRetryable: job.publishRetryable,
    error: job.error ?? null,
    lastDm: job.lastDm ?? null,
    stateHistory: job.stateHistory,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

const CreateJobBody = z.object({
  url: z.string().min(1).max(500),
  senderId: z
    .string()
    .regex(/^\d{5,30}$/)
    .optional(),
});
const CaptionBody = z.object({ caption: z.string().min(1).max(2200) });

async function loadJob(c: Container, req: Request, res: Response): Promise<JobRecord | null> {
  const jobId = String(req.params.jobId ?? '');
  const job = /^[0-9a-f-]{36}$/.test(jobId) ? await c.repo.findByJobId(jobId) : null;
  if (!job) res.status(404).json({ error: 'job not found' });
  return job;
}

/**
 * Manual REST endpoints for testing an authorized Reel URL without Instagram DMs.
 * Enabled only when ADMIN_API_TOKEN is set. DMs still go to the job's sender
 * (the first ALLOWED_SENDER_IDS entry by default) unless DM_DRY_RUN=true.
 */
export function adminController(c: Container) {
  return {
    createJob: async (req: Request, res: Response) => {
      const parsed = CreateJobBody.safeParse(req.body);
      if (!parsed.success)
        return void res.status(400).json({ error: 'body must be {"url": "<instagram reel url>"}' });
      const link = parseInstagramPermalink(parsed.data.url);
      if (!link)
        return void res
          .status(400)
          .json({ error: 'url must be an instagram.com /reel/, /p/ or /tv/ link' });
      const senderId = parsed.data.senderId ?? [...c.config.instagram.allowedSenderIds][0];
      if (!senderId) return void res.status(400).json({ error: 'ALLOWED_SENDER_IDS is empty' });
      if (!c.config.instagram.allowedSenderIds.has(senderId)) {
        return void res.status(403).json({ error: 'senderId is not in ALLOWED_SENDER_IDS' });
      }
      const { job, created } = await c.jobs.handleReelShare({
        senderId,
        messageId: `admin:${randomUUID()}`,
        sourceKind: 'admin_api',
        permalink: link.canonicalUrl,
        shortcode: link.shortcode,
      });
      if (!job) return void res.status(500).json({ error: 'job not created' });
      res.status(created ? 202 : 200).json({ created, job: publicJob(job) });
    },
    listJobs: async (_req: Request, res: Response) => {
      res.json({ jobs: (await c.repo.listRecent(50)).map(publicJob) });
    },
    getJob: async (req: Request, res: Response) => {
      const job = await loadJob(c, req, res);
      if (job) res.json({ job: publicJob(job) });
    },
    publish: async (req: Request, res: Response) => {
      const job = await loadJob(c, req, res);
      if (!job) return;
      await c.jobs.post(job);
      res.status(202).json({ job: publicJob((await c.repo.findByJobId(job.jobId))!) });
    },
    cancel: async (req: Request, res: Response) => {
      const job = await loadJob(c, req, res);
      if (!job) return;
      await c.jobs.cancel(job);
      res.json({ job: publicJob((await c.repo.findByJobId(job.jobId))!) });
    },
    setCaption: async (req: Request, res: Response) => {
      const job = await loadJob(c, req, res);
      if (!job) return;
      const parsed = CaptionBody.safeParse(req.body);
      if (!parsed.success)
        return void res.status(400).json({ error: 'body must be {"caption": "..."}' });
      await c.jobs.setCaption(job, parsed.data.caption);
      res.json({ job: publicJob((await c.repo.findByJobId(job.jobId))!) });
    },
    cleanup: async (_req: Request, res: Response) => {
      res.json({ report: await c.cleanup.runOnce() });
    },
  };
}
