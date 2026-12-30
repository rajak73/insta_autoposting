import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { JobModel } from '../../src/models/Job.js';
import { ALLOWED_SENDER, OTHER_SENDER, TEST_VERIFY_TOKEN } from '../helpers/config.js';
import { codeFrom, createHarness, textWebhook } from '../helpers/harness.js';
import { ffmpegAvailable } from '../helpers/media.js';
import { useTestDatabase } from '../helpers/mongo.js';
import { fixture, withSender } from '../helpers/webhooks.js';

useTestDatabase();

const PREVIEW_READY = /Preview ready ✅/;

describe('webhook endpoints', () => {
  it('GET /health reports ok with the database up and no secrets', async () => {
    const { app } = createHarness();
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'up', dryRun: true, r2Configured: true });
    expect(JSON.stringify(res.body)).not.toMatch(/token|secret/i);
  });

  it('answers the Meta verification challenge only with the right verify token', async () => {
    const { app } = createHarness();
    const ok = await request(app).get('/webhooks/instagram').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': TEST_VERIFY_TOKEN,
      'hub.challenge': '1158201444',
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('1158201444');

    const bad = await request(app).get('/webhooks/instagram').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': 'wrong-token-xxxxx',
      'hub.challenge': '1158201444',
    });
    expect(bad.status).toBe(403);
    const xss = await request(app).get('/webhooks/instagram').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': TEST_VERIFY_TOKEN,
      'hub.challenge': '<script>',
    });
    expect(xss.status).toBe(403);
  });

  it('rejects webhooks with a missing or invalid signature and creates nothing', async () => {
    const h = createHarness();
    const missing = await request(h.app)
      .post('/webhooks/instagram')
      .set('content-type', 'application/json')
      .send(JSON.stringify(fixture('ig_reel')));
    expect(missing.status).toBe(401);
    const wrong = await h.sendWebhook(fixture('ig_reel'), { secret: 'not-the-app-secret-000' });
    expect(wrong.status).toBe(401);
    await h.settle();
    expect(await JobModel.countDocuments()).toBe(0);
  });

  it('rejects oversized payloads', async () => {
    const { app } = createHarness();
    const res = await request(app)
      .post('/webhooks/instagram')
      .set('content-type', 'application/json')
      .send('x'.repeat(1_100_000));
    expect(res.status).toBe(413);
  });
});

describe('sender and source verification', () => {
  it('rejects non-allowlisted senders before any lookup, download or DM', async () => {
    const h = createHarness();
    const res = await h.sendWebhook(withSender(fixture('text_permalink'), OTHER_SENDER));
    expect(res.status).toBe(200);
    await h.settle();
    expect(await JobModel.countDocuments()).toBe(0);
    expect(h.insta.calls).toEqual({ meta: 0, download: 0 });
    expect(h.cdnFetch.calls).toHaveLength(0);
    expect(h.messenger.texts).toHaveLength(0);
  });

  it('rejects a Reel whose owner is not allowlisted, without downloading it', async () => {
    const h = createHarness({ instaloader: { owner: 'random_stranger' } });
    await h.sendWebhook(fixture('text_permalink'));
    await h.settle();
    const job = await JobModel.findOne().lean();
    expect(job?.state).toBe('REJECTED');
    expect(job?.error?.code).toBe('SOURCE_NOT_ALLOWED');
    expect(h.insta.calls.download).toBe(0);
    expect(h.messenger.last()).toMatch(
      /@random_stranger, which is not in ALLOWED_SOURCE_USERNAMES/,
    );
  });

  it('a fixture ig_reel webhook creates exactly one job even when delivered twice', async () => {
    const h = createHarness();
    await h.sendWebhook(fixture('ig_reel'));
    await h.sendWebhook(fixture('ig_reel'));
    await h.settle();
    expect(await JobModel.countDocuments()).toBe(1);
    const job = await JobModel.findOne().lean();
    expect(job).toMatchObject({
      sourceKind: 'ig_reel',
      sourceReelId: '18012345678901234',
      senderId: ALLOWED_SENDER,
    });
    // Meta sends no owner for ig_reel; without manual confirmation the source cannot be verified.
    expect(job?.state).toBe('REJECTED');
    expect(job?.error?.code).toBe('SOURCE_UNVERIFIED');
    expect(h.cdnFetch.calls).toHaveLength(0); // nothing downloaded
    expect(h.messenger.all()).toMatch(/Reel received\. I am preparing the preview\./);
    expect(h.messenger.last()).toMatch(/could not verify which account owns this Reel/);
  });

  it('re-sharing a Reel that is already in progress does not create a second job', async () => {
    const h = createHarness({ env: { ALLOW_MANUAL_SOURCE_CONFIRMATION: 'true' } });
    await h.sendWebhook(fixture('ig_reel'));
    await h.settle();
    const again = fixture('ig_reel') as any;
    again.entry[0].messaging[0].message.mid = 'mid.another-share-of-same-reel';
    await h.sendWebhook(again);
    await h.settle();
    expect(await JobModel.countDocuments()).toBe(1);
    expect(h.messenger.last()).toMatch(/already in progress/);
  });

  it('re-sharing a Reel whose preparation failed starts a fresh job', async () => {
    const h = createHarness({ env: { ALLOW_MANUAL_SOURCE_CONFIRMATION: 'true' } });
    await h.sendWebhook(fixture('ig_reel'));
    await h.settle();
    const failed = (await JobModel.findOne().lean())!;
    await JobModel.updateOne({ jobId: failed.jobId }, { $set: { state: 'PROCESSING_FAILED' } });

    const again = fixture('ig_reel') as any;
    again.entry[0].messaging[0].message.mid = 'mid.share-after-failure';
    await h.sendWebhook(again);
    await h.settle();

    expect((await JobModel.findOne({ jobId: failed.jobId }).lean())!.state).toBe('EXPIRED');
    const fresh = await JobModel.findOne({ originalMessageId: 'mid.share-after-failure' }).lean();
    expect(fresh?.state).toBe('AWAITING_SOURCE_CONFIRMATION');
    expect(h.messenger.all()).not.toMatch(/already in progress/);
  });
});

describe.skipIf(!ffmpegAvailable())(
  'end-to-end pipeline (real FFmpeg, mocked Meta/R2/downloaders)',
  () => {
    it('shared link → preview → POST (dry run) → completed without publishing', async () => {
      const h = createHarness({ instaloader: { caption: 'Sunset at the beach 🌅 #travel' } });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();

      const job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('AWAITING_CONFIRMATION');
      expect(job.sourceOwnerUsername).toBe('allowed_creator');
      expect(job.downloaderUsed).toBe('instaloader');
      expect(job.outputMedia).toMatchObject({
        width: 1080,
        height: 1920,
        videoCodec: 'h264',
        audioCodec: 'aac',
      });
      expect(job.finalCaption).toBe(
        'Sunset at the beach 🌅 #travel\n\nSource: @allowed_creator\n@mybrand',
      );

      // preview + thumbnail uploaded to (mocked) R2 under an opaque key
      expect([...h.s3.objects.keys()].sort()).toEqual([
        `reel-bot/jobs/${job.jobId}/preview.mp4`,
        `reel-bot/jobs/${job.jobId}/thumbnail.jpg`,
      ]);
      expect(h.s3.objects.get(`reel-bot/jobs/${job.jobId}/preview.mp4`)?.contentType).toBe(
        'video/mp4',
      );
      // no local copies kept once R2 has the preview
      expect(fs.existsSync(path.join(h.tempDir, job.jobId))).toBe(false);

      const dm = h.messenger.all();
      expect(dm).toMatch(PREVIEW_READY);
      expect(dm).toContain('Source: @allowed_creator');
      expect(dm).toContain(`POST ${job.confirmationCode}`);
      expect(dm).toContain(`CANCEL ${job.confirmationCode}`);
      expect(dm).toContain('X-Amz-Signature'); // secure presigned preview link
      const preview = h.messenger.texts.find((t) => PREVIEW_READY.test(t.text));
      expect(preview?.quickReplies).toEqual([
        `POST ${job.confirmationCode}`,
        `CANCEL ${job.confirmationCode}`,
      ]);

      // Tapping the POST button sends its text back, along with the payload.
      const tap = textWebhook(`POST ${job.confirmationCode}`) as any;
      tap.entry[0].messaging[0].message.quick_reply = { payload: `POST ${job.confirmationCode}` };
      await h.sendWebhook(tap);
      await h.settle();
      const done = (await JobModel.findOne().lean())!;
      expect(done.state).toBe('PUBLISHED');
      expect(done.dryRun).toBe(true);
      expect(done.publishedMediaId).toBeNull();
      expect(h.graph.count('POST', /media_publish/)).toBe(0);
      expect(h.graph.count('POST', /\/media$/)).toBe(0);
      expect(h.s3.objects.size).toBe(0); // temporary files deleted after completion
      expect(h.messenger.last()).toMatch(/Dry run complete ✅.*nothing was published/s);
    });

    it('POST <code> publishes exactly once, even with concurrent and repeated POSTs', async () => {
      const h = createHarness({ realPublisher: true });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const code = codeFrom(h.messenger);

      await Promise.all([
        h.sendWebhook(textWebhook(`POST ${code}`, 'mid.post-a')),
        h.sendWebhook(textWebhook(`post ${code}`, 'mid.post-b')),
        h.sendWebhook(textWebhook(`Post ${code}`, 'mid.post-c')),
      ]);
      await h.settle();
      await h.sendWebhook(textWebhook(`POST ${code}`, 'mid.post-d'));
      await h.settle();

      expect(h.graph.count('POST', /\/media$/)).toBe(1);
      expect(h.graph.count('POST', /media_publish$/)).toBe(1);
      const job = (await JobModel.findOne().lean())!;
      expect(job).toMatchObject({
        state: 'PUBLISHED',
        dryRun: false,
        instagramContainerId: '17900000000000001',
        publishedMediaId: '17800000000000009',
        publishedPermalink: 'https://www.instagram.com/reel/PUBLISHED01/',
      });
      const create = h.graph.calls.find((c) => c.path.endsWith('/media'))!;
      expect(create.body).toMatchObject({ media_type: 'REELS', share_to_feed: true });
      expect((create.body as { video_url: string }).video_url).toMatch(
        /^https:\/\/.*preview\.mp4\?/,
      );
      expect(h.messenger.all()).toContain(
        'Published successfully ✅\nhttps://www.instagram.com/reel/PUBLISHED01/',
      );
      expect(h.messenger.last()).toMatch(/already published/);
      expect(h.s3.objects.size).toBe(0);
    });

    it('never publishes without the correct code', async () => {
      const h = createHarness({ realPublisher: true });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const code = codeFrom(h.messenger);
      const wrong = code === '0000' ? '0001' : '0000';
      await h.sendWebhook(textWebhook(`POST ${wrong}`));
      await h.sendWebhook(textWebhook(`POST ${code}`, 'mid.from-stranger', OTHER_SENDER));
      await h.sendWebhook(textWebhook('POST'));
      await h.settle();
      expect(h.graph.count('POST', /media_publish$/)).toBe(0);
      expect((await JobModel.findOne().lean())!.state).toBe('AWAITING_CONFIRMATION');
      expect(h.messenger.all()).toContain(`No job found for code ${wrong}`);
      expect(h.messenger.last()).toMatch(/Please include the code/);
    });

    it('CANCEL <code> deletes R2 objects and local files and is idempotent', async () => {
      const h = createHarness();
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const code = codeFrom(h.messenger);
      expect(h.s3.objects.size).toBe(2);

      await h.sendWebhook(textWebhook(`cancel ${code}`));
      await h.settle();
      const job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('CANCELLED');
      expect(job.cleanedUpAt).toBeInstanceOf(Date);
      expect(h.s3.objects.size).toBe(0);
      expect(h.s3.deleted).toHaveLength(2);
      expect(fs.existsSync(path.join(h.tempDir, job.jobId))).toBe(false);
      expect(h.messenger.last()).toBe(`Cancelled ${code}. Temporary files deleted.`);

      await h.sendWebhook(textWebhook(`CANCEL ${code}`));
      await h.sendWebhook(textWebhook(`POST ${code}`));
      await h.settle();
      expect(h.messenger.all()).toContain(`${code} was already cancelled.`);
      expect((await JobModel.findOne().lean())!.state).toBe('CANCELLED');
    });

    it('STATUS <code> reports the state; CAPTION <code> edits the caption', async () => {
      const h = createHarness();
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const code = codeFrom(h.messenger);
      await h.sendWebhook(textWebhook(`status ${code}`));
      await h.settle();
      expect(h.messenger.last()).toMatch(
        new RegExp(
          `^${code}: AWAITING_CONFIRMATION \\(dry run\\)\\nSource: @allowed_creator\\nExpires in \\d+ min`,
        ),
      );

      await h.sendWebhook(textWebhook(`CAPTION ${code} Brand new caption ✨\nsecond line`));
      await h.settle();
      const job = (await JobModel.findOne().lean())!;
      expect(job.finalCaption).toBe('Brand new caption ✨\nsecond line');
      expect(job.captionEdited).toBe(true);
    });

    it('expired confirmation codes cannot be used and their files are deleted', async () => {
      const h = createHarness({ realPublisher: true });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const code = codeFrom(h.messenger);
      h.clock.advanceMinutes(61);
      await h.sendWebhook(textWebhook(`POST ${code}`));
      await h.settle();
      const job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('EXPIRED');
      expect(h.graph.count('POST', /media_publish$/)).toBe(0);
      expect(h.s3.objects.size).toBe(0);
      expect(h.messenger.last()).toMatch(/has expired/);
    });

    it('falls back to the next downloader when the first fails', async () => {
      const h = createHarness({
        env: { ALLOW_MANUAL_SOURCE_CONFIRMATION: 'true' },
        instaloader: {
          metaError: 'INSTALOADER_LOGIN_REQUIRED',
          downloadError: 'INSTALOADER_LOGIN_REQUIRED',
        },
      });
      await h.sendWebhook(fixture('ig_reel'));
      await h.settle();
      let job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('AWAITING_SOURCE_CONFIRMATION');
      expect(h.messenger.last()).toContain(`SOURCE ${job.confirmationCode} @username`);

      await h.sendWebhook(textWebhook(`SOURCE ${job.confirmationCode} @Allowed_Creator`));
      await h.settle();
      job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('AWAITING_CONFIRMATION');
      expect(job.sourceVerifiedBy).toBe('manual');
      expect(job.downloaderUsed).toBe('direct');
      expect(h.cdnFetch.calls[0]).toContain('lookaside.fbsbx.com');
    });

    it('manual SOURCE confirmation still enforces the allowlist', async () => {
      const h = createHarness({ env: { ALLOW_MANUAL_SOURCE_CONFIRMATION: 'true' } });
      await h.sendWebhook(fixture('ig_reel'));
      await h.settle();
      const code = (await JobModel.findOne().lean())!.confirmationCode;
      await h.sendWebhook(textWebhook(`SOURCE ${code} @someone_else`));
      await h.settle();
      expect((await JobModel.findOne().lean())!.state).toBe('REJECTED');
      expect(h.cdnFetch.calls).toHaveLength(0);
    });

    it('asks for the original MP4 when every downloader fails, then accepts the MP4', async () => {
      const h = createHarness({ instaloader: { downloadError: 'INSTALOADER_LOGIN_REQUIRED' } });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      let job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('DOWNLOAD_FAILED');
      expect(h.messenger.last()).toMatch(
        /^I could not obtain the authorized video file from this Reel link\. Please send the original MP4 file\./,
      );
      expect(job.downloadAttempts.map((a) => `${a.adapter}:${a.ok}`)).toEqual([
        'instaloader:metadata:true',
        'instaloader:false',
        'direct:false', // no CDN URL for a pasted link
      ]);

      await h.sendWebhook(fixture('video_attachment'));
      await h.settle();
      job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('AWAITING_CONFIRMATION');
      expect(job.downloaderUsed).toBe('direct');
      expect(h.messenger.all()).toMatch(PREVIEW_READY);
    });

    it('discards a download whose owner differs from the verified owner', async () => {
      const h = createHarness({ instaloader: { downloadOwner: 'impostor' } });
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('REJECTED');
      expect(job.error?.code).toBe('OWNER_MISMATCH');
      expect(h.s3.objects.size).toBe(0);
      // local files are gone and the job no longer points at them
      expect(job.localPaths).toEqual({
        workDir: null,
        source: null,
        processed: null,
        thumbnail: null,
      });
    });

    it('records a failed DM delivery on the job instead of faking success', async () => {
      const h = createHarness();
      // The first DM ("Reel received") fails; processing must continue regardless.
      h.messenger.failNext = true;
      await h.sendWebhook(fixture('text_permalink'));
      await h.settle();
      const job = (await JobModel.findOne().lean())!;
      expect(job.state).toBe('AWAITING_CONFIRMATION');
      expect(h.messenger.texts.some((t) => /Reel received/.test(t.text))).toBe(false);
      expect(job.lastDm?.status).toBe('sent'); // the later preview DM was delivered

      h.messenger.failNext = true;
      expect(await h.c.jobs.notify(job, 'hello')).toBe(false);
      const after = (await JobModel.findOne({ jobId: job.jobId }).lean())!;
      expect(after.lastDm).toMatchObject({ status: 'failed', error: 'simulated DM failure' });
    });
  },
);
