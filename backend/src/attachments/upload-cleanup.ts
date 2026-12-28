import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { finalize, type Observable } from 'rxjs';

import { UPLOAD_TMP_DIR } from './upload';

/**
 * Deletes the temporary upload file when the request ends, however it ends. Multer writes the
 * file before route params are validated and before the handler runs, so a request rejected by
 * a pipe (bad id) or by authorization would otherwise leave it behind. Must be listed after
 * `FileInterceptor` in `@UseInterceptors`.
 */
@Injectable()
export class UploadCleanupInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<{ file?: { path?: unknown } }>();
    return next.handle().pipe(
      finalize(() => {
        const path = request.file?.path;
        if (typeof path === 'string') void rm(path, { force: true });
      }),
    );
  }
}

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const MAX_AGE_MS = 30 * 60 * 1000;

/** Safety net: removes temporary uploads older than 30 minutes (e.g. after a crash). */
@Injectable()
export class UploadTmpSweeper implements OnModuleInit, OnApplicationShutdown {
  private timer: NodeJS.Timeout | undefined;

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async sweep(now = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await readdir(UPLOAD_TMP_DIR);
    } catch {
      return 0; // nothing uploaded yet
    }
    let removed = 0;
    for (const name of names) {
      const path = join(UPLOAD_TMP_DIR, name);
      try {
        if (now - (await stat(path)).mtimeMs > MAX_AGE_MS) {
          await rm(path, { force: true });
          removed += 1;
        }
      } catch {
        // Removed concurrently: fine.
      }
    }
    return removed;
  }
}
