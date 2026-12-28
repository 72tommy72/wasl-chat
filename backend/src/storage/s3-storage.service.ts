import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

import {
  assertValidKey,
  StorageObjectNotFoundError,
  StorageService,
  type ByteRange,
  type StoredObject,
} from './storage.service';

export interface S3StorageOptions {
  bucket: string;
  region: string;
  /** For S3-compatible services (R2, MinIO, …); AWS when unset. */
  endpoint?: string | undefined;
  /** `https://endpoint/bucket/key` instead of `https://bucket.endpoint/key` (MinIO, most emulators). */
  forcePathStyle: boolean;
  /** Static credentials; when unset, the AWS default chain applies (IAM role, env, profile). */
  credentials?: { accessKeyId: string; secretAccessKey: string } | undefined;
}

/** Above this, files are uploaded in parts, several at a time (S3's minimum part is 5 MiB). */
const PART_SIZE = 8 * 1024 * 1024;
/** DeleteObjects accepts at most 1,000 keys per request. */
const DELETE_BATCH = 1_000;

/**
 * Files in an S3-compatible bucket. The bucket stays private: every download goes through the
 * API, which checks the signed URL and serves the bytes with its own security headers
 * (docs/attachments.md). Objects are immutable (every write uses a new key), so a reader never
 * sees a half-written file.
 */
export class S3StorageService extends StorageService {
  readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: S3StorageOptions) {
    super();
    this.bucket = options.bucket;
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle,
      credentials: options.credentials,
      maxAttempts: 3,
    });
  }

  async putFile(key: string, sourcePath: string): Promise<void> {
    assertValidKey(key);
    await new Upload({
      client: this.client,
      params: { Bucket: this.bucket, Key: key, Body: createReadStream(sourcePath) },
      partSize: PART_SIZE,
      queueSize: 4,
      leavePartsOnError: false,
    }).done();
  }

  async putBuffer(key: string, data: Buffer): Promise<void> {
    assertValidKey(key);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data }));
  }

  async open(key: string, range?: ByteRange): Promise<StoredObject> {
    assertValidKey(key);
    try {
      const object = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(range === undefined ? {} : { Range: `bytes=${String(range.start)}-${String(range.end)}` }),
        }),
      );
      if (!(object.Body instanceof Readable)) throw new Error('S3 returned no readable body');
      return { stream: object.Body, sizeBytes: object.ContentLength ?? 0 };
    } catch (error: unknown) {
      if (isNotFound(error)) throw new StorageObjectNotFoundError(key);
      throw error;
    }
  }

  async copy(fromKey: string, toKey: string): Promise<void> {
    assertValidKey(fromKey);
    assertValidKey(toKey);
    try {
      await this.client.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: toKey,
          // Keys match [a-z0-9._/-]: nothing to encode, but the format requires it.
          CopySource: `${this.bucket}/${encodeURIComponent(fromKey).replaceAll('%2F', '/')}`,
        }),
      );
    } catch (error: unknown) {
      if (isNotFound(error)) throw new StorageObjectNotFoundError(fromKey);
      throw error;
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) assertValidKey(key);
    for (let index = 0; index < keys.length; index += DELETE_BATCH) {
      const batch = keys.slice(index, index + DELETE_BATCH);
      const result = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      // Missing keys are not errors in S3; anything reported here is (permissions, throttling).
      const failed = result.Errors ?? [];
      if (failed.length > 0) {
        throw new Error(
          `Could not delete ${String(failed.length)} objects: ${failed[0]?.Code ?? 'unknown error'}`,
        );
      }
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    (error.name === 'NoSuchKey' || error.name === 'NotFound' || error.$metadata.httpStatusCode === 404)
  );
}
