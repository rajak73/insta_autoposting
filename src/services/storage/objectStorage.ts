import fs from 'node:fs';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { R2Config } from '../../config/env.js';
import { AppError } from '../../utils/errors.js';
import type { Logger } from '../../utils/logger.js';

export type ArtifactKind = 'original' | 'processed' | 'thumbnail';

export interface ObjectStorage {
  readonly configured: boolean;
  /** Object key for a job artifact. Built only from the random job UUID — no personal data. */
  keyFor(jobId: string, kind: ArtifactKind): string;
  upload(key: string, filePath: string, contentType: string): Promise<void>;
  /** A URL Meta's servers (and the operator's phone) can GET without credentials. */
  getUrl(key: string, expiresInSec: number): Promise<string>;
  delete(keys: readonly (string | null | undefined)[]): Promise<number>;
  /** Keys under the bot prefix last modified before `before` (abandoned-object sweep). */
  listOlderThan(before: Date, limit?: number): Promise<string[]>;
  ping(): Promise<void>;
}

const FILE_NAMES: Record<ArtifactKind, string> = {
  original: 'original.mp4',
  processed: 'preview.mp4',
  thumbnail: 'thumbnail.jpg',
};

export const CONTENT_TYPES: Record<ArtifactKind, string> = {
  original: 'video/mp4',
  processed: 'video/mp4',
  thumbnail: 'image/jpeg',
};

/** Minimal surface of S3Client we use — lets tests inject a fake. */
export interface S3Like {
  send(command: unknown): Promise<unknown>;
}

export type Presigner = (
  client: S3Like,
  command: GetObjectCommand,
  expiresIn: number,
) => Promise<string>;

const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;

export class R2ObjectStorage implements ObjectStorage {
  readonly configured = true;
  private readonly client: S3Like;
  private readonly presign: Presigner;

  constructor(
    private readonly cfg: R2Config,
    private readonly logger: Logger,
    deps: { client?: S3Like; presign?: Presigner } = {},
  ) {
    this.client =
      deps.client ??
      new S3Client({
        region: 'auto',
        endpoint: cfg.endpoint,
        credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
        // Cloudflare recommends only sending/validating checksums when required.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    this.presign =
      deps.presign ??
      ((client, command, expiresIn) => getSignedUrl(client as S3Client, command, { expiresIn }));
  }

  keyFor(jobId: string, kind: ArtifactKind): string {
    if (!/^[0-9a-f-]{36}$/.test(jobId)) throw new AppError('INVALID_JOB_ID', 'Invalid job id');
    return `${this.cfg.keyPrefix}/jobs/${jobId}/${FILE_NAMES[kind]}`;
  }

  async upload(key: string, filePath: string, contentType: string): Promise<void> {
    const { size } = await fs.promises.stat(filePath);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: fs.createReadStream(filePath),
          ContentLength: size,
          ContentType: contentType,
          // Short-lived previews: allow a player to cache briefly, never shared caches.
          CacheControl: 'private, max-age=3600',
          ContentDisposition: 'inline',
        }),
      );
    } catch (err) {
      throw new AppError('R2_UPLOAD_FAILED', `Upload to R2 failed (${(err as Error).name})`, {
        cause: err,
        retryable: true,
      });
    }
    this.logger.info({ key, bytes: size }, 'uploaded to R2');
  }

  async getUrl(key: string, expiresInSec: number): Promise<string> {
    if (this.cfg.publicBaseUrl) {
      return `${this.cfg.publicBaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
    }
    const expiresIn = Math.max(60, Math.min(MAX_PRESIGN_SECONDS, Math.round(expiresInSec)));
    return this.presign(
      this.client,
      new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }),
      expiresIn,
    );
  }

  async delete(keys: readonly (string | null | undefined)[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (!key) continue;
      if (!key.startsWith(`${this.cfg.keyPrefix}/`)) {
        throw new AppError(
          'R2_KEY_OUTSIDE_PREFIX',
          'Refusing to delete an object outside the bot prefix',
        );
      }
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      deleted++;
    }
    if (deleted) this.logger.info({ deleted }, 'deleted R2 objects');
    return deleted;
  }

  async listOlderThan(before: Date, limit = 500): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = (await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.cfg.bucket,
          Prefix: `${this.cfg.keyPrefix}/jobs/`,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      )) as ListObjectsV2CommandOutput;
      for (const obj of page.Contents ?? []) {
        if (obj.Key && obj.LastModified && obj.LastModified < before) keys.push(obj.Key);
        if (keys.length >= limit) return keys;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  async ping(): Promise<void> {
    await this.client.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
  }
}

/** Placeholder used when R2 is not configured (development only). Every operation fails loudly. */
export class UnconfiguredStorage implements ObjectStorage {
  readonly configured = false;
  keyFor(jobId: string, kind: ArtifactKind): string {
    return `unconfigured/${jobId}/${FILE_NAMES[kind]}`;
  }
  private fail(): never {
    throw new AppError('R2_NOT_CONFIGURED', 'Cloudflare R2 is not configured (set R2_* variables)');
  }
  upload(): Promise<void> {
    return Promise.reject(this.failError());
  }
  getUrl(): Promise<string> {
    return Promise.reject(this.failError());
  }
  delete(keys: readonly (string | null | undefined)[]): Promise<number> {
    return Promise.resolve(keys.filter(Boolean).length === 0 ? 0 : this.fail());
  }
  listOlderThan(): Promise<string[]> {
    return Promise.resolve([]);
  }
  ping(): Promise<void> {
    return Promise.reject(this.failError());
  }
  private failError(): AppError {
    return new AppError(
      'R2_NOT_CONFIGURED',
      'Cloudflare R2 is not configured (set R2_* variables)',
    );
  }
}
