import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GetObjectCommand } from '@aws-sdk/client-s3';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { R2ObjectStorage, type S3Like } from '../../src/services/storage/objectStorage.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { testConfig } from '../helpers/config.js';

const JOB = '3f2b6a1e-8c4d-4e5f-9a0b-1c2d3e4f5a6b';

class FakeS3 implements S3Like {
  commands: unknown[] = [];
  objects = new Map<
    string,
    { body: Buffer; contentType?: string; cacheControl?: string; lastModified: Date }
  >();
  async send(command: unknown): Promise<unknown> {
    this.commands.push(command);
    if (command instanceof PutObjectCommand) {
      const input = command.input;
      const chunks: Buffer[] = [];
      for await (const c of input.Body as fs.ReadStream) chunks.push(c as Buffer);
      this.objects.set(input.Key!, {
        body: Buffer.concat(chunks),
        contentType: input.ContentType,
        cacheControl: input.CacheControl,
        lastModified: new Date(),
      });
      return {};
    }
    if (command instanceof DeleteObjectCommand) {
      this.objects.delete(command.input.Key!);
      return {};
    }
    if (command instanceof ListObjectsV2Command) {
      return {
        Contents: [...this.objects.entries()].map(([Key, o]) => ({
          Key,
          LastModified: o.lastModified,
        })),
        IsTruncated: false,
      };
    }
    return {};
  }
}

function storage(env: Record<string, string> = {}) {
  const s3 = new FakeS3();
  const presigned: { key: string; expiresIn: number }[] = [];
  const cfg = testConfig(env).r2!;
  const store = new R2ObjectStorage(cfg, createSilentLogger(), {
    client: s3,
    presign: async (_c, cmd: GetObjectCommand, expiresIn) => {
      presigned.push({ key: cmd.input.Key!, expiresIn });
      return `https://testaccount.r2.cloudflarestorage.com/test-bucket/${cmd.input.Key}?X-Amz-Expires=${expiresIn}&X-Amz-Signature=abc`;
    },
  });
  return { s3, store, presigned };
}

describe('R2ObjectStorage', () => {
  it('builds keys from the job UUID only (no personal data)', () => {
    const { store } = storage();
    expect(store.keyFor(JOB, 'processed')).toBe(`reel-bot/jobs/${JOB}/preview.mp4`);
    expect(store.keyFor(JOB, 'thumbnail')).toBe(`reel-bot/jobs/${JOB}/thumbnail.jpg`);
    expect(() => store.keyFor('../../etc', 'processed')).toThrow();
  });

  it('uploads files with MIME type and cache headers', async () => {
    const { s3, store } = storage();
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-')), 'p.mp4');
    fs.writeFileSync(f, 'VIDEO');
    const key = store.keyFor(JOB, 'processed');
    await store.upload(key, f, 'video/mp4');
    const obj = s3.objects.get(key)!;
    expect(obj.body.toString()).toBe('VIDEO');
    expect(obj.contentType).toBe('video/mp4');
    expect(obj.cacheControl).toBe('private, max-age=3600');
  });

  it('returns presigned URLs with bounded expiry when no public base URL is set', async () => {
    const { store, presigned } = storage();
    const url = await store.getUrl(store.keyFor(JOB, 'processed'), 3600);
    expect(url).toContain('X-Amz-Signature');
    expect(presigned[0]!.expiresIn).toBe(3600);
    await store.getUrl(store.keyFor(JOB, 'processed'), 60 * 24 * 3600);
    expect(presigned[1]!.expiresIn).toBe(7 * 24 * 3600); // S3 presign maximum
  });

  it('returns public URLs when R2_PUBLIC_BASE_URL is configured', async () => {
    const { store, presigned } = storage({ R2_PUBLIC_BASE_URL: 'https://media.example.com/' });
    expect(await store.getUrl(store.keyFor(JOB, 'processed'), 60)).toBe(
      `https://media.example.com/reel-bot/jobs/${JOB}/preview.mp4`,
    );
    expect(presigned).toHaveLength(0);
  });

  it('deletes only keys inside the bot prefix', async () => {
    const { s3, store } = storage();
    s3.objects.set(store.keyFor(JOB, 'processed'), {
      body: Buffer.from('x'),
      lastModified: new Date(),
    });
    expect(await store.delete([store.keyFor(JOB, 'processed'), null, undefined])).toBe(1);
    expect(s3.objects.size).toBe(0);
    await expect(store.delete(['other-app/secret.mp4'])).rejects.toMatchObject({
      code: 'R2_KEY_OUTSIDE_PREFIX',
    });
  });

  it('lists abandoned objects older than a cutoff', async () => {
    const { s3, store } = storage();
    s3.objects.set('reel-bot/jobs/a/preview.mp4', {
      body: Buffer.from(''),
      lastModified: new Date('2020-01-01'),
    });
    s3.objects.set('reel-bot/jobs/b/preview.mp4', {
      body: Buffer.from(''),
      lastModified: new Date(),
    });
    expect(await store.listOlderThan(new Date(Date.now() - 3600_000))).toEqual([
      'reel-bot/jobs/a/preview.mp4',
    ]);
  });
});
