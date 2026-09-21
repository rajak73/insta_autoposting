import { describe, expect, it, vi } from 'vitest';
import { GraphClient } from '../../src/services/instagram/graphClient.js';
import {
  DryRunPublisher,
  GraphReelPublisher,
  PublishError,
  ReelContainerApi,
  type ContainerStatusCode,
} from '../../src/services/instagram/publisher.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { jsonResponse } from '../helpers/fakes.js';
import { fakeGraph } from '../helpers/fakeGraph.js';

const logger = createSilentLogger();
const IG = '17841400000000001';
const TOKEN = 'IGAAtest-token-not-real-000000000000';

function setup(statusSequence: ContainerStatusCode[], extra: Record<string, () => Response> = {}) {
  let i = 0;
  const g = fakeGraph({
    [`GET ${IG}/content_publishing_limit`]: () =>
      jsonResponse({ data: [{ quota_usage: 3, config: { quota_total: 50 } }] }),
    [`POST ${IG}/media`]: () => jsonResponse({ id: 'container-1' }),
    'GET container-1': () =>
      jsonResponse({
        id: 'container-1',
        status_code: statusSequence[Math.min(i++, statusSequence.length - 1)],
      }),
    [`POST ${IG}/media_publish`]: () => jsonResponse({ id: 'media-99' }),
    'GET media-99': () =>
      jsonResponse({
        permalink: 'https://www.instagram.com/reel/ABCDEF123/',
        shortcode: 'ABCDEF123',
      }),
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, () => v()])),
  });
  const graph = new GraphClient({
    host: 'https://graph.instagram.com',
    version: 'v24.0',
    token: async () => TOKEN,
    logger,
    fetchImpl: g.fetchImpl,
  });
  const sleeps: number[] = [];
  let clock = 0;
  const containers = new ReelContainerApi(
    graph,
    IG,
    {
      initialMs: 10_000,
      maxMs: 60_000,
      timeoutMs: 600_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    },
    logger,
  );
  return {
    g,
    graph,
    containers,
    sleeps,
    publisher: new GraphReelPublisher(graph, containers, IG, logger),
  };
}

const req = (over: Partial<Parameters<GraphReelPublisher['publish']>[0]> = {}) => ({
  jobId: 'job-1',
  videoUrl: 'https://r2.example/preview.mp4?X-Amz-Signature=x',
  caption: 'Hello',
  shareToFeed: true,
  onContainerCreated: vi.fn(async () => undefined),
  ...over,
});

describe('GraphReelPublisher (official Content Publishing flow)', () => {
  it('creates a REELS container, polls with backoff, publishes once and fetches the permalink', async () => {
    const { g, publisher, sleeps } = setup(['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED']);
    const r = req();
    const res = await publisher.publish(r);

    expect(res).toEqual({
      containerId: 'container-1',
      mediaId: 'media-99',
      permalink: 'https://www.instagram.com/reel/ABCDEF123/',
      dryRun: false,
      containerStatus: 'PUBLISHED',
    });
    const create = g.calls.find((c) => c.method === 'POST' && c.path === `${IG}/media`)!;
    expect(create.body).toEqual({
      media_type: 'REELS',
      video_url: r.videoUrl,
      caption: 'Hello',
      share_to_feed: true,
    });
    expect(create.authorization).toBe(`Bearer ${TOKEN}`);
    expect(create.query.access_token).toBeUndefined(); // token never in the URL
    expect(r.onContainerCreated).toHaveBeenCalledWith('container-1');
    expect(g.count('POST', /media_publish$/)).toBe(1);
    expect(g.calls.find((c) => c.path.endsWith('media_publish'))!.body).toEqual({
      creation_id: 'container-1',
    });
    expect(sleeps).toEqual([10_000, 16_000]); // exponential backoff between polls
  });

  it('resumes an existing container instead of creating a new one', async () => {
    const { g, publisher } = setup(['FINISHED']);
    await publisher.publish(req({ existingContainerId: 'container-1' }));
    expect(g.count('POST', /\/media$/)).toBe(0);
    expect(g.count('POST', /media_publish$/)).toBe(1);
  });

  it('never publishes a container that is already PUBLISHED (crash recovery)', async () => {
    const { g, publisher } = setup(['PUBLISHED']);
    const res = await publisher.publish(req({ existingContainerId: 'container-1' }));
    expect(res.alreadyPublished).toBe(true);
    expect(g.count('POST', /media_publish$/)).toBe(0);
  });

  it.each([
    ['ERROR', 'CONTAINER_ERROR'],
    ['EXPIRED', 'CONTAINER_EXPIRED'],
  ] as const)('fails safely on %s containers without publishing', async (status, code) => {
    const { g, publisher } = setup(['IN_PROGRESS', status]);
    const err = await publisher.publish(req()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err).toMatchObject({ code, safeToRetry: true, containerUnusable: true });
    expect(g.count('POST', /media_publish$/)).toBe(0);
  });

  it('times out when processing never finishes', async () => {
    const { publisher, g } = setup(['IN_PROGRESS']);
    const err = await publisher.publish(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'PUBLISH_TIMEOUT',
      safeToRetry: true,
      containerUnusable: false,
    });
    expect(g.count('POST', /media_publish$/)).toBe(0);
  });

  it('refuses to start when the publishing quota is exhausted', async () => {
    const { publisher, g } = setup(['FINISHED'], {
      [`GET ${IG}/content_publishing_limit`]: () =>
        jsonResponse({ data: [{ quota_usage: 50, config: { quota_total: 50 } }] }),
    });
    await expect(publisher.publish(req())).rejects.toMatchObject({
      code: 'PUBLISH_QUOTA_EXCEEDED',
    });
    expect(g.count('POST', /\/media$/)).toBe(0);
  });

  it('treats an ambiguous media_publish failure as success if the container shows PUBLISHED', async () => {
    let publishedYet = false;
    const { publisher } = setup(['FINISHED'], {
      [`POST ${IG}/media_publish`]: () => {
        publishedYet = true;
        return jsonResponse(
          { error: { message: 'Service temporarily unavailable', code: 2 } },
          503,
        );
      },
      'GET container-1': () =>
        jsonResponse({ status_code: publishedYet ? 'PUBLISHED' : 'FINISHED' }),
    });
    const res = await publisher.publish(req());
    expect(res.alreadyPublished).toBe(true);
  });

  it('marks media_publish failures as not safe to retry unless the container is still FINISHED', async () => {
    let polls = 0;
    const { publisher } = setup(['FINISHED'], {
      [`POST ${IG}/media_publish`]: () =>
        jsonResponse({ error: { message: 'boom', code: 2 } }, 500),
      // FINISHED before publishing; an indeterminate state after the failed publish call
      'GET container-1': () =>
        jsonResponse({ status_code: polls++ === 0 ? 'FINISHED' : 'IN_PROGRESS' }),
    });
    await expect(
      publisher.publish(req({ existingContainerId: 'container-1' })),
    ).rejects.toMatchObject({ safeToRetry: false });
  });
});

describe('DryRunPublisher', () => {
  it('never calls any Instagram endpoint in simulate mode', async () => {
    const { g } = setup(['FINISHED']);
    const res = await new DryRunPublisher(logger, null).publish(req());
    expect(res.dryRun).toBe(true);
    expect(res.containerId).toMatch(/^dry-run-/);
    expect(res.containerStatus).toBe('DRY_RUN_SIMULATED');
    expect(g.calls).toHaveLength(0);
  });

  it('can validate a real container but still never calls media_publish', async () => {
    const { g, containers } = setup(['IN_PROGRESS', 'FINISHED']);
    const res = await new DryRunPublisher(logger, containers).publish(req());
    // Meta's real status is kept so the operator can see the container was accepted
    expect(res).toMatchObject({
      dryRun: true,
      containerId: 'container-1',
      mediaId: null,
      containerStatus: 'FINISHED',
    });
    expect(g.count('POST', /\/media$/)).toBe(1);
    expect(g.count('POST', /media_publish$/)).toBe(0);
  });

  it('validates the request shape', async () => {
    await expect(
      new DryRunPublisher(logger, null).publish(req({ videoUrl: 'http://insecure/x.mp4' })),
    ).rejects.toMatchObject({ code: 'INVALID_VIDEO_URL' });
    await expect(
      new DryRunPublisher(logger, null).publish(req({ caption: 'x'.repeat(2201) })),
    ).rejects.toMatchObject({ code: 'CAPTION_TOO_LONG' });
  });
});

describe('GraphClient', () => {
  it('sanitizes Graph errors and never includes the token', async () => {
    const g = fakeGraph({
      'GET me': () =>
        jsonResponse(
          {
            error: {
              message: `Invalid OAuth access token - ${TOKEN}`,
              code: 190,
              fbtrace_id: 'abc',
            },
          },
          400,
        ),
    });
    const graph = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v24.0',
      token: async () => TOKEN,
      logger,
      fetchImpl: g.fetchImpl,
    });
    const err = await graph.request('GET', 'me').catch((e: unknown) => e);
    expect((err as Error).message).not.toContain(TOKEN);
    expect(err).toMatchObject({ graphCode: 190, status: 400, retryable: false });
  });

  it('uses the configured API version', async () => {
    const graph = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v26.0',
      token: async () => TOKEN,
      logger,
    });
    expect(graph.url('123/media', { fields: 'id' })).toBe(
      'https://graph.instagram.com/v26.0/123/media?fields=id',
    );
    expect(() => graph.url('../../evil?x=1')).toThrow();
  });
});
