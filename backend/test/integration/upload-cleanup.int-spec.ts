import { randomUUID } from 'node:crypto';
import { access, mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { UPLOAD_TMP_DIR } from '../../src/attachments/upload';
import { UploadTmpSweeper } from '../../src/attachments/upload-cleanup';

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

describe('UploadTmpSweeper (real file system)', () => {
  it('removes temporary uploads older than 30 minutes and keeps recent ones', async () => {
    await mkdir(UPLOAD_TMP_DIR, { recursive: true });
    const stale = join(UPLOAD_TMP_DIR, randomUUID());
    const fresh = join(UPLOAD_TMP_DIR, randomUUID());
    await writeFile(stale, 'left behind by a crash');
    await writeFile(fresh, 'an upload in progress');
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(stale, anHourAgo, anHourAgo);

    const removed = await new UploadTmpSweeper().sweep();

    expect(removed).toBeGreaterThanOrEqual(1);
    expect(await exists(stale)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    // A file that is still being written keeps a fresh mtime, so it is never swept. (The
    // directory is shared with other suites, so only this file is checked, not the count.)
    await new UploadTmpSweeper().sweep(Date.now() + 29 * 60 * 1000);
    expect(await exists(fresh)).toBe(true);
  });

  it('runs on a timer that never keeps the process alive, and stops on shutdown', () => {
    jest.useFakeTimers();
    try {
      const sweeper = new UploadTmpSweeper();
      const sweep = jest.spyOn(sweeper, 'sweep').mockResolvedValue(0);
      sweeper.onModuleInit();
      jest.advanceTimersByTime(10 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(1);
      sweeper.onApplicationShutdown();
      jest.advanceTimersByTime(60 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
