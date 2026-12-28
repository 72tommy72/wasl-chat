import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

import {
  assertValidKey,
  StorageObjectNotFoundError,
  StorageService,
  type ByteRange,
  type StoredObject,
} from './storage.service';

/**
 * Files on the local disk under one root directory. Writes go to a temporary name and are
 * renamed into place, so a reader never sees a half-written file. For several instances, the
 * directory must be shared storage, or use an object-storage driver instead.
 */
export class LocalStorageService extends StorageService {
  private readonly root: string;

  constructor(rootDir: string) {
    super();
    this.root = resolve(rootDir);
  }

  async putFile(key: string, sourcePath: string): Promise<void> {
    await this.write(key, (temporary) => copyFile(sourcePath, temporary));
  }

  async putBuffer(key: string, data: Buffer): Promise<void> {
    await this.write(key, (temporary) => writeFile(temporary, data));
  }

  async open(key: string, range?: ByteRange): Promise<StoredObject> {
    const path = this.pathOf(key);
    try {
      const info = await stat(path);
      if (!info.isFile()) throw new StorageObjectNotFoundError(key);
      if (range === undefined) return { stream: createReadStream(path), sizeBytes: info.size };
      const end = Math.min(range.end, info.size - 1);
      return {
        stream: createReadStream(path, { start: range.start, end }),
        sizeBytes: Math.max(0, end - range.start + 1),
      };
    } catch (error: unknown) {
      if (isMissing(error) || error instanceof StorageObjectNotFoundError) {
        throw new StorageObjectNotFoundError(key);
      }
      throw error;
    }
  }

  async copy(fromKey: string, toKey: string): Promise<void> {
    const source = this.pathOf(fromKey);
    try {
      await this.write(toKey, (temporary) => copyFile(source, temporary));
    } catch (error: unknown) {
      if (isMissing(error)) throw new StorageObjectNotFoundError(fromKey);
      throw error;
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    await Promise.all(keys.map((key) => rm(this.pathOf(key), { force: true })));
  }

  private async write(key: string, fill: (temporaryPath: string) => Promise<void>): Promise<void> {
    const path = this.pathOf(key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.partial`;
    try {
      await fill(temporary);
      await rename(temporary, path);
    } catch (error: unknown) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private pathOf(key: string): string {
    assertValidKey(key);
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('Storage key escapes the root');
    return path;
  }
}

/** Duck-typed on purpose: `instanceof Error` fails for errors created in another realm. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
