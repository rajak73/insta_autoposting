import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { buildContainer, type Container } from '../../src/container.js';
import { DirectVideoAttachmentDownloader } from '../../src/services/downloaders/directVideoDownloader.js';
import type { ReelDownloader, ReelMetadata } from '../../src/services/downloaders/types.js';
import { GraphClient } from '../../src/services/instagram/graphClient.js';
import type { Messenger, SendOutcome } from '../../src/services/instagram/messenger.js';
import {
  GraphReelPublisher,
  ReelContainerApi,
  type ReelPublisher,
} from '../../src/services/instagram/publisher.js';
import { R2ObjectStorage } from '../../src/services/storage/objectStorage.js';
import { AppError } from '../../src/utils/errors.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { DEFAULT_MEDIA_HOST_SUFFIXES } from '../../src/utils/urlSafety.js';
import { testConfig, TEST_IG_USER_ID } from './config.js';
import { fakeFetch, jsonResponse, publicResolver, videoResponse } from './fakes.js';
import { fakeGraph } from './fakeGraph.js';
import { FakeS3, fakePresign } from './fakeS3.js';
import { resolveFfmpeg, SAMPLE } from './media.js';
import { sign } from './webhooks.js';

export const ADMIN_TOKEN = 'admin-token-for-tests-0123456789';

/** Records every DM instead of calling Meta. */
export class RecordingMessenger implements Messenger {
  readonly texts: { to: string; text: string; quickReplies?: readonly string[] }[] = [];
  readonly videos: { to: string; url: string }[] = [];
  failNext = false;

  sendText(to: string, text: string, quickReplies?: readonly string[]): Promise<SendOutcome> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new AppError('GRAPH_API_ERROR', 'simulated DM failure'));
    }
    this.texts.push({ to, text, quickReplies });
    return Promise.resolve({ status: 'sent', messageIds: [`m${this.texts.length}`] });
  }
  sendVideo(to: string, url: string): Promise<SendOutcome> {
    this.videos.push({ to, url });
    return Promise.resolve({ status: 'sent', messageIds: [] });
  }
  last(): string {
    return this.texts.at(-1)?.text ?? '';
  }
  all(): string {
    return this.texts.map((t) => t.text).join('\n---\n');
  }
}

export interface FakeAdapterOptions {
  owner?: string | null;
  caption?: string | null;
  metaError?: string;
  downloadError?: string;
  source?: string;
  /** Owner reported by the download itself (for mismatch tests). */
  downloadOwner?: string | null;
}

/** Instaloader-like adapter double: handles instagram.com permalinks, no subprocess/network. */
export function fakeInstagramAdapter(name: 'instaloader' | 'yt-dlp', o: FakeAdapterOptions = {}) {
  const calls = { meta: 0, download: 0 };
  const meta = (owner: string | null | undefined): ReelMetadata => ({
    ownerUsername: owner ?? null,
    caption: o.caption ?? null,
    durationSec: 4,
    isVideo: true,
    shortcode: 'CtYF7Tqr7Ju',
    mediaId: null,
    source: name,
  });
  const adapter: ReelDownloader = {
    name,
    canHandle: async (url) => url.startsWith('https://www.instagram.com/'),
    resolveMetadata: async () => {
      calls.meta++;
      if (o.metaError) throw new AppError(o.metaError, 'metadata unavailable');
      return meta(o.owner === undefined ? 'allowed_creator' : o.owner);
    },
    download: async (input) => {
      calls.download++;
      if (o.downloadError) throw new AppError(o.downloadError, 'download unavailable');
      const filePath = path.join(input.destDir, `source-${name}.mp4`);
      fs.copyFileSync(o.source ?? SAMPLE.landscape, filePath);
      return {
        filePath,
        sizeBytes: fs.statSync(filePath).size,
        metadata: meta(
          o.downloadOwner === undefined ? (o.owner ?? 'allowed_creator') : o.downloadOwner,
        ),
      };
    },
  };
  return { adapter, calls };
}

export interface HarnessOptions {
  env?: Record<string, string | undefined>;
  adapters?: 'default' | ReelDownloader[];
  instaloader?: FakeAdapterOptions;
  /** Use the real GraphReelPublisher against a fake Graph API instead of DRY_RUN. */
  realPublisher?: boolean;
  containerStatuses?: string[];
}

export interface Harness {
  c: Container;
  app: Express;
  messenger: RecordingMessenger;
  s3: FakeS3;
  graph: ReturnType<typeof fakeGraph>;
  cdnFetch: ReturnType<typeof fakeFetch>;
  insta: ReturnType<typeof fakeInstagramAdapter>;
  clock: { now: Date; advanceMinutes(m: number): void };
  tempDir: string;
  sendWebhook(
    payload: unknown,
    opts?: { secret?: string; signature?: string },
  ): Promise<request.Response>;
  settle(): Promise<void>;
}

export function createHarness(o: HarnessOptions = {}): Harness {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-bot-it-'));
  const { ffmpeg, ffprobe } = resolveFfmpeg();
  const config = testConfig({
    TEMP_DIR: tempDir,
    FFMPEG_PATH: ffmpeg,
    FFPROBE_PATH: ffprobe,
    VIDEO_PRESET: 'ultrafast',
    ADMIN_API_TOKEN: ADMIN_TOKEN,
    ...(o.realPublisher ? { DRY_RUN: 'false' } : {}),
    ...o.env,
  });
  const logger = createSilentLogger();
  const clock = {
    now: new Date(),
    advanceMinutes(m: number) {
      this.now = new Date(this.now.getTime() + m * 60_000);
    },
  };
  const now = () => new Date(Math.max(Date.now(), clock.now.getTime()));

  const messenger = new RecordingMessenger();
  const s3 = new FakeS3();
  const storage = new R2ObjectStorage(config.r2!, logger, { client: s3, presign: fakePresign });

  // Meta CDN double for the direct adapter (webhook attachment URLs).
  const cdnFetch = fakeFetch({
    'https://lookaside.fbsbx.com/': () => videoResponse(fs.readFileSync(SAMPLE.landscape)),
  });
  const insta = fakeInstagramAdapter('instaloader', o.instaloader);
  const adapters =
    o.adapters && o.adapters !== 'default'
      ? o.adapters
      : [
          insta.adapter,
          new DirectVideoAttachmentDownloader(DEFAULT_MEDIA_HOST_SUFFIXES, {
            fetchImpl: cdnFetch,
            resolver: publicResolver,
          }),
        ];

  const statuses = o.containerStatuses ?? ['IN_PROGRESS', 'FINISHED'];
  let pollIndex = 0;
  const graph = fakeGraph({
    [`GET ${TEST_IG_USER_ID}/content_publishing_limit`]: () =>
      jsonResponse({ data: [{ quota_usage: 0, config: { quota_total: 50 } }] }),
    [`POST ${TEST_IG_USER_ID}/media`]: () => jsonResponse({ id: '17900000000000001' }),
    'GET 17900000000000001': () =>
      jsonResponse({ status_code: statuses[Math.min(pollIndex++, statuses.length - 1)] }),
    [`POST ${TEST_IG_USER_ID}/media_publish`]: () => jsonResponse({ id: '17800000000000009' }),
    'GET 17800000000000009': () =>
      jsonResponse({ permalink: 'https://www.instagram.com/reel/PUBLISHED01/' }),
  });
  let publisher: ReelPublisher | undefined;
  if (o.realPublisher) {
    const client = new GraphClient({
      host: 'https://graph.instagram.com',
      version: 'v24.0',
      token: async () => 'IGAAtest',
      logger,
      fetchImpl: graph.fetchImpl,
    });
    const containers = new ReelContainerApi(
      client,
      TEST_IG_USER_ID,
      { initialMs: 1, maxMs: 2, timeoutMs: 5_000 },
      logger,
    );
    publisher = new GraphReelPublisher(client, containers, TEST_IG_USER_ID, logger);
  }

  const c = buildContainer(config, {
    logger,
    messenger,
    storage,
    downloaders: adapters,
    now,
    fetchImpl: graph.fetchImpl,
    ...(publisher ? { publisher } : {}),
  });
  const app = createApp(c);

  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await c.pending.drain(30_000);
      await c.processingRunner.whenIdle();
      await c.publishRunner.whenIdle();
      if (c.pending.size === 0 && c.processingRunner.size === 0 && c.publishRunner.size === 0)
        return;
    }
  };

  return {
    c,
    app,
    messenger,
    s3,
    graph,
    cdnFetch,
    insta,
    clock,
    tempDir,
    settle,
    sendWebhook: (payload, opts = {}) => {
      const raw = JSON.stringify(payload);
      return request(app)
        .post('/webhooks/instagram')
        .set('content-type', 'application/json')
        .set('x-hub-signature-256', opts.signature ?? sign(raw, opts.secret))
        .send(raw);
    },
  };
}

/** Build a text-message webhook from the allowlisted sender. */
export function textWebhook(
  text: string,
  mid = `mid.${Math.random().toString(36).slice(2)}`,
  sender = '1234567890123456',
) {
  return {
    object: 'instagram',
    entry: [
      {
        id: TEST_IG_USER_ID,
        time: Date.now(),
        messaging: [
          {
            sender: { id: sender },
            recipient: { id: TEST_IG_USER_ID },
            timestamp: Date.now(),
            message: { mid, text },
          },
        ],
      },
    ],
  };
}

export function codeFrom(messages: RecordingMessenger): string {
  const m = /POST (\d{4})/.exec(messages.all());
  if (!m) throw new Error(`no confirmation code in DMs:\n${messages.all()}`);
  return m[1]!;
}
