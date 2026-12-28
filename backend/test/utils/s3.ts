import { randomUUID } from 'node:crypto';

import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { ConfigService } from '@nestjs/config';

import { validateEnv, type EnvironmentVariables } from '../../src/config/env.validation';
import { TEST_S3_ENDPOINT } from '../test-env';

/** Settings of the S3 emulator used by the tests (any credentials are accepted). */
export const TEST_S3 = {
  region: 'us-east-1',
  endpoint: TEST_S3_ENDPOINT,
  forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
};

/** Creates a fresh bucket, so suites never see each other's objects. */
export async function createTestBucket(): Promise<string> {
  const bucket = `chat-test-${randomUUID().slice(0, 8)}`;
  const client = new S3Client(TEST_S3);
  try {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  } finally {
    client.destroy();
  }
  return bucket;
}

/** The test environment with object storage in `bucket` instead of the local disk. */
export function s3Config(bucket: string): ConfigService<EnvironmentVariables, true> {
  const env = validateEnv({
    ...process.env,
    STORAGE_DRIVER: 's3',
    S3_BUCKET: bucket,
    S3_REGION: TEST_S3.region,
    S3_ENDPOINT: TEST_S3.endpoint,
    S3_FORCE_PATH_STYLE: 'true',
    S3_ACCESS_KEY_ID: TEST_S3.credentials.accessKeyId,
    S3_SECRET_ACCESS_KEY: TEST_S3.credentials.secretAccessKey,
  });
  return {
    get: (key: keyof EnvironmentVariables) => env[key],
  } as unknown as ConfigService<EnvironmentVariables, true>;
}
