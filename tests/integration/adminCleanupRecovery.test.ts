import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { JobModel } from '../../src/models/Job.js';
import { StoredTokenModel } from '../../src/models/StoredToken.js';
import { PublishError } from '../../src/services/instagram/publisher.js';
import { TokenProvider } from '../../src/services/instagram/tokenProvider.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { ALLOWED_SENDER, OTHER_SENDER } from '../helpers/config.js';
import { jsonResponse } from '../helpers/fakes.js';
import { fakeGraph } from '../helpers/fakeGraph.js';
import { ADMIN_TOKEN, codeFrom, createHarness, textWebhook } from '../helpers/harness.js';
import { ffmpegAvailable } from '../helpers/media.js';
import { useTestDatabase } from '../helpers/mongo.js';
import { fixture } from '../helpers/webhooks.js';

useTestDatabase();

const REEL_URL = 'https://www.instagram.com/reel/CtYF7Tqr7Ju/';

describe('admin REST endpoint (manual testing of an authorized Reel URL)', () => {
  it('requires the admin bearer token', async () => {
    const { app } = createHarness();
    expect((await request(app).post('/admin/jobs').send({ url: REEL_URL })).status).toBe(401);
    expect(
      (
        await request(app)
          .get('/admin/jobs')
          .set('authorization', 'Bearer wrong-token-000000000000')
      ).status,
    ).toBe(401);
  });

  it('is not mounted when ADMIN_API_TOKEN is unset', async () => {
    const { app } = createHarness({ env: { ADMIN_API_TOKEN: undefined } });
    expect(
      (await request(app).get('/admin/jobs').set('authorization', `Bearer ${ADMIN_TOKEN}`)).status,
    ).toBe(404);
  });

  it('validates input', async () => {
    const { app } = createHarness();
    const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
    expect(
      (
        await request(app)
          .post('/admin/jobs')
          .set(auth)
          .send({ url: 'https://evil.example/reel/x' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/admin/jobs')
          .set(auth)
          .send({ url: REEL_URL, senderId: OTHER_SENDER })
      ).status,
    ).toBe(403);
  });

  it.skipIf(!ffmpegAvailable())(
    'creates a job for a URL and drives it to publish (dry run)',
    async () => {
      const h = createHarness();
      const auth = { authorization: `Bearer ${ADMIN_TOKEN}` };
      const created = await request(h.app)
        .post('/admin/jobs')
        .set(auth)
        .send({ url: `${REEL_URL}?igsh=abc` });
      expect(created.status).toBe(202);
      expect(created.body.job).toMatchObject({
        state: 'RECEIVED',
        sourceKind: 'admin_api',
        sourceReelUrl: REEL_URL,
      });
      await h.settle();

      const jobId = created.body.job.jobId as string;
      const got = await request(h.app).get(`/admin/jobs/${jobId}`).set(auth);
      expect(got.body.job.state).toBe('AWAITING_CONFIRMATION');
      expect(JSON.stringify(got.body)).not.toMatch(/lookaside|localPaths/);

      const cap = await request(h.app)
        .patch(`/admin/jobs/${jobId}/caption`)
        .set(auth)
        .send({ caption: 'Admin caption' });
      expect(cap.body.job.finalCaption).toBe('Admin caption');

      await request(h.app).post(`/admin/jobs/${jobId}/publish`).set(auth);
      await h.settle();
      const done = await request(h.app).get(`/admin/jobs/${jobId}`).set(auth);
      expect(done.body.job).toMatchObject({ state: 'PUBLISHED', dryRun: true });
      // DMs go to the allowlisted operator
      expect(h.messenger.texts.every((t) => t.to === ALLOWED_SENDER)).toBe(true);
    },
  );
});

describe.skipIf(!ffmpegAvailable())('cleanup', () => {
  it('expires waiting jobs past their code expiry and deletes their files', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    expect(h.s3.objects.size).toBe(2);
    h.clock.advanceMinutes(120);
    const report = await h.c.cleanup.runOnce();
    expect(report.expired).toBe(1);
    expect((await JobModel.findOne().lean())!.state).toBe('EXPIRED');
    expect(h.s3.objects.size).toBe(0);
    expect(h.messenger.last()).toMatch(/has expired/);
  });

  it('removes orphaned temp directories and R2 objects', async () => {
    const h = createHarness();
    const orphanId = '11111111-2222-4333-8444-555555555555';
    const dir = path.join(h.tempDir, orphanId);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'source.mp4'), 'x');
    const old = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(dir, old, old);
    h.s3.objects.set(`reel-bot/jobs/${orphanId}/preview.mp4`, {
      body: Buffer.from('x'),
      lastModified: new Date('2020-01-01'),
    });
    const unrelated = path.join(h.tempDir, 'not-a-job-dir');
    fs.mkdirSync(unrelated);

    const report = await h.c.cleanup.runOnce();
    expect(report.orphanDirs).toBe(1);
    expect(report.orphanObjects).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true); // only UUID job dirs are touched
  });

  it('retries cleanup for finished jobs whose deletion failed earlier', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const job = (await JobModel.findOne().lean())!;
    // Simulate a cancelled job whose R2 deletion previously failed.
    await JobModel.updateOne(
      { jobId: job.jobId },
      { $set: { state: 'CANCELLED', cleanedUpAt: null, codeActive: false } },
    );
    const report = await h.c.cleanup.runOnce();
    expect(report.recleaned).toBe(1);
    expect(h.s3.objects.size).toBe(0);
  });
});

describe.skipIf(!ffmpegAvailable())('data deletion', () => {
  it('deletes every job of a Reel owner with its files, and leaves other people alone', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const job = (await JobModel.findOne().lean())!;
    expect(h.s3.objects.size).toBe(2);
    await JobModel.create({
      jobId: '99999999-8888-4777-8666-555555555555',
      state: 'CANCELLED',
      codeActive: false,
      confirmationCode: '7777',
      senderId: ALLOWED_SENDER,
      sourceKind: 'url',
      originalMessageId: 'mid.someone-else',
      sourceOwnerUsername: 'someone_else',
    });

    expect(await h.c.jobs.forget({ sourceOwnerUsername: 'allowed_creator' })).toEqual({
      deleted: 1,
      kept: 0,
    });
    expect(await JobModel.findOne({ jobId: job.jobId })).toBeNull();
    expect(h.s3.objects.size).toBe(0);
    expect(fs.existsSync(path.join(h.tempDir, job.jobId))).toBe(false);
    expect(await JobModel.countDocuments()).toBe(1);
  });

  it('keeps a job that is being published', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    await JobModel.updateOne({}, { $set: { state: 'PUBLISHING' } });
    expect(await h.c.jobs.forget({ senderId: ALLOWED_SENDER })).toEqual({ deleted: 0, kept: 1 });
    expect(await JobModel.countDocuments()).toBe(1);
    expect(h.s3.objects.size).toBe(2);
  });
});

describe.skipIf(!ffmpegAvailable())('publish failures and recovery', () => {
  it('a failed container (ERROR) is reported, nothing is published, and POST can retry', async () => {
    const h = createHarness({ realPublisher: true, containerStatuses: ['ERROR'] });
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const code = codeFrom(h.messenger);
    await h.sendWebhook(textWebhook(`POST ${code}`, 'mid.p1'));
    await h.settle();
    let job = (await JobModel.findOne().lean())!;
    expect(job.state).toBe('PUBLISH_FAILED');
    expect(job.publishRetryable).toBe(true);
    expect(job.instagramContainerId).toBeNull(); // unusable container dropped
    expect(h.graph.count('POST', /media_publish$/)).toBe(0);
    expect(h.messenger.last()).toMatch(/Nothing was published\. Reply POST/);
    expect(h.s3.objects.size).toBe(2); // preview kept for the retry

    await h.sendWebhook(textWebhook(`POST ${code}`, 'mid.p2'));
    await h.settle();
    job = (await JobModel.findOne().lean())!;
    expect(job.publishAttempts).toBe(2);
    expect(h.graph.count('POST', /\/media$/)).toBe(2); // fresh container for the retry
  });

  it('a publish that may have gone through keeps its code alive instead of expiring right away', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const code = codeFrom(h.messenger);
    h.clock.advanceMinutes(50); // close to the 60-minute code expiry
    vi.spyOn(h.c.publisher, 'publish').mockRejectedValueOnce(
      new PublishError('PUBLISH_FAILED', 'timeout', {
        safeToRetry: false,
        containerUnusable: false,
      }),
    );
    await h.sendWebhook(textWebhook(`POST ${code}`));
    await h.settle();
    expect(h.messenger.last()).toMatch(/may or may not have been published/);

    h.clock.advanceMinutes(30); // past the original expiry
    expect((await h.c.cleanup.runOnce()).expired).toBe(0);
    expect((await JobModel.findOne().lean())!.state).toBe('PUBLISH_FAILED');
  });

  it('on restart, in-flight processing is failed cleanly and PUBLISHING resumes with the saved container', async () => {
    const h = createHarness({ realPublisher: true, containerStatuses: ['FINISHED'] });
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const job = (await JobModel.findOne().lean())!;
    // Simulate a crash after the container was created but before publishing finished.
    await JobModel.updateOne(
      { jobId: job.jobId },
      { $set: { state: 'PUBLISHING', instagramContainerId: '17900000000000001' } },
    );
    // And a second job that was mid-FFmpeg.
    await JobModel.create({
      jobId: '99999999-8888-4777-8666-555555555555',
      state: 'PROCESSING',
      confirmationCode: '7777',
      senderId: ALLOWED_SENDER,
      sourceKind: 'url',
      originalMessageId: 'mid.crashed',
    });

    const res = await h.c.jobs.recoverInterruptedJobs();
    await h.settle();
    expect(res).toMatchObject({ failed: 1, publishing: 1 });
    expect(h.graph.count('POST', /\/media$/)).toBe(0); // no new container
    expect(h.graph.count('POST', /media_publish$/)).toBe(1);
    expect((await JobModel.findOne({ jobId: job.jobId }).lean())!.state).toBe('PUBLISHED');
    const crashed = (await JobModel.findOne({ confirmationCode: '7777' }).lean())!;
    expect(crashed.state).toBe('PROCESSING_FAILED');
    expect(crashed.error?.code).toBe('INTERRUPTED');
  });
});

describe('token storage', () => {
  it('stores refreshed tokens encrypted and prefers them afterwards', async () => {
    const key = Buffer.alloc(32, 7);
    const g = fakeGraph({
      'GET refresh_access_token': () =>
        jsonResponse({
          access_token: 'IGAAnewtoken-000000000000000000',
          token_type: 'bearer',
          expires_in: 5_184_000,
        }),
    });
    const fetchImpl: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      expect(url.searchParams.get('grant_type')).toBe('ig_refresh_token');
      return g.fetchImpl(`https://graph.instagram.com/v0.0/refresh_access_token`, init);
    };
    const tp = new TokenProvider('IGAAoldtoken-000000000000000000', key, createSilentLogger(), {
      host: 'https://graph.instagram.com',
      fetchImpl,
    });
    expect(await tp.get()).toBe('IGAAoldtoken-000000000000000000');
    const { expiresAt } = await tp.refresh();
    expect(expiresAt?.getTime()).toBeGreaterThan(Date.now());

    const stored = (await StoredTokenModel.findOne().lean())!;
    expect(JSON.stringify(stored)).not.toContain('IGAAnewtoken');
    const fresh = new TokenProvider('IGAAoldtoken-000000000000000000', key, createSilentLogger());
    expect(await fresh.get()).toBe('IGAAnewtoken-000000000000000000');
    const wrongKey = new TokenProvider(
      'IGAAoldtoken-000000000000000000',
      Buffer.alloc(32, 9),
      createSilentLogger(),
    );
    expect(await wrongKey.get()).toBe('IGAAoldtoken-000000000000000000');
  });

  it('ignores a stored token after .env gets a new token, or once it has expired', async () => {
    const key = Buffer.alloc(32, 3);
    const { encrypt } = await import('../../src/utils/crypto.js');
    const { tokenFingerprint } = await import('../../src/services/instagram/tokenProvider.js');
    const oldEnv = 'IGAAenvtoken-one-00000000000000000';
    const store = (expiresAt: Date | null, sourceEnv = oldEnv) =>
      StoredTokenModel.updateOne(
        { name: 'instagram_user_token' },
        {
          $set: {
            ...encrypt('IGAArefreshed-000000000000000000', key),
            sourceFingerprint: tokenFingerprint(sourceEnv),
            expiresAt,
            refreshedAt: new Date(),
          },
        },
        { upsert: true },
      );

    await store(new Date(Date.now() + 86_400_000));
    expect(await new TokenProvider(oldEnv, key, createSilentLogger()).get()).toBe(
      'IGAArefreshed-000000000000000000',
    );
    // Operator pasted a brand-new dashboard token into .env → it must win.
    expect(
      await new TokenProvider(
        'IGAAenvtoken-two-00000000000000000',
        key,
        createSilentLogger(),
      ).get(),
    ).toBe('IGAAenvtoken-two-00000000000000000');
    // Expired stored token → fall back to .env.
    await store(new Date(Date.now() - 1000));
    expect(await new TokenProvider(oldEnv, key, createSilentLogger()).get()).toBe(oldEnv);
  });
});
