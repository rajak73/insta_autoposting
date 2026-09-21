import type fs from 'node:fs';
import {
  DeleteObjectCommand,
  type GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import type { S3Like } from '../../src/services/storage/objectStorage.js';

/** In-memory S3/R2 double: stores uploaded bytes so tests can assert uploads and deletions. */
export class FakeS3 implements S3Like {
  readonly objects = new Map<
    string,
    { body: Buffer; contentType?: string; cacheControl?: string; lastModified: Date }
  >();
  readonly deleted: string[] = [];

  async send(command: unknown): Promise<unknown> {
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
      this.deleted.push(command.input.Key!);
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
    if (command instanceof HeadBucketCommand) return {};
    throw new Error(`FakeS3: unsupported command ${(command as object).constructor.name}`);
  }
}

export const fakePresign = async (_c: S3Like, cmd: GetObjectCommand, expiresIn: number) =>
  `https://acct.r2.cloudflarestorage.com/bucket/${cmd.input.Key}?X-Amz-Expires=${expiresIn}&X-Amz-Signature=fake`;
