import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { S3StorageService } from '../../src/storage/s3-storage.service';
import { StorageObjectNotFoundError } from '../../src/storage/storage.service';
import { createTestBucket, TEST_S3 } from '../utils/s3';

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe('S3StorageService (S3-compatible server)', () => {
  let storage: S3StorageService;
  let dir: string;

  beforeAll(async () => {
    storage = new S3StorageService({ bucket: await createTestBucket(), ...TEST_S3 });
    dir = await mkdtemp(join(tmpdir(), 's3-spec-'));
  });

  afterAll(async () => {
    storage.client.destroy();
    await rm(dir, { recursive: true, force: true });
  });

  it('stores buffers and files, and reads them back whole or by range', async () => {
    await storage.putBuffer('attachments/2026/10/hello', Buffer.from('hello world'));
    const whole = await storage.open('attachments/2026/10/hello');
    expect(whole.sizeBytes).toBe(11);
    expect((await readAll(whole.stream)).toString()).toBe('hello world');

    const part = await storage.open('attachments/2026/10/hello', { start: 6, end: 10 });
    expect(part.sizeBytes).toBe(5);
    expect((await readAll(part.stream)).toString()).toBe('world');
  });

  it('uploads large files in parts', async () => {
    // Above the 8 MiB part size: a multipart upload with two parts.
    const data = randomBytes(9 * 1024 * 1024 + 123);
    const path = join(dir, 'large.bin');
    await writeFile(path, data);
    await storage.putFile('attachments/2026/10/large', path);

    const stored = await storage.open('attachments/2026/10/large');
    expect(stored.sizeBytes).toBe(data.length);
    expect((await readAll(stored.stream)).equals(data)).toBe(true);
  });

  it('copies objects, and reports missing ones as not found', async () => {
    await storage.putBuffer('attachments/a/source', Buffer.from('copy me'));
    await storage.copy('attachments/a/source', 'attachments/forwarded/target');
    expect(
      (await readAll((await storage.open('attachments/forwarded/target')).stream)).toString(),
    ).toBe('copy me');

    await expect(storage.open('attachments/none/missing')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    await expect(
      storage.copy('attachments/none/missing', 'attachments/none/x'),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundError);
  });

  it('deletes many objects, ignoring keys that do not exist', async () => {
    const keys = Array.from({ length: 5 }, (_, index) => `thumbnails/batch/${String(index)}.webp`);
    for (const key of keys) await storage.putBuffer(key, Buffer.from(key));
    await storage.delete([...keys, 'thumbnails/batch/never-existed.webp']);
    for (const key of keys) {
      await expect(storage.open(key)).rejects.toBeInstanceOf(StorageObjectNotFoundError);
    }
    await expect(storage.delete([])).resolves.toBeUndefined();
  });

  it('refuses keys the server would never generate', async () => {
    await expect(storage.putBuffer('../escape', Buffer.from('x'))).rejects.toThrow(
      'Invalid storage key',
    );
    await expect(storage.open('attachments/../../etc/passwd')).rejects.toThrow(
      'Invalid storage key',
    );
  });
});
