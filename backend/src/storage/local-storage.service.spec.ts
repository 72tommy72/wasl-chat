import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LocalStorageService } from './local-storage.service';
import { StorageObjectNotFoundError } from './storage.service';

describe('LocalStorageService', () => {
  let root: string;
  let storage: LocalStorageService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'storage-spec-'));
    storage = new LocalStorageService(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('stores, opens, copies and deletes objects', async () => {
    await storage.putBuffer('attachments/2026/10/a', Buffer.from('hello'));
    const source = join(root, 'upload.tmp');
    await writeFile(source, 'from file');
    await storage.putFile('attachments/2026/10/b', source);
    await storage.copy('attachments/2026/10/a', 'attachments/copy/c');

    const opened = await storage.open('attachments/2026/10/a');
    expect(opened.sizeBytes).toBe(5);
    opened.stream.destroy();
    expect(await readFile(join(root, 'attachments/2026/10/b'), 'utf8')).toBe('from file');
    expect(await readFile(join(root, 'attachments/copy/c'), 'utf8')).toBe('hello');

    await storage.delete(['attachments/2026/10/a', 'attachments/never/existed']);
    await expect(storage.open('attachments/2026/10/a')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    await expect(storage.copy('attachments/missing/x', 'attachments/y/z')).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });

  it.each(['../escape', 'attachments/../../etc/passwd', '/absolute/path', 'Upper/Case', 'single', 'a//b', 'a/b/'])(
    'refuses the malformed key %s',
    async (key) => {
      await expect(storage.putBuffer(key, Buffer.from('x'))).rejects.toThrow(/Invalid storage key|escapes/);
    },
  );
});
