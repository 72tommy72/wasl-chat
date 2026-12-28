import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FileInterceptor } from '@nestjs/platform-express';
import type { ApiBodyOptions } from '@nestjs/swagger';
import { diskStorage } from 'multer';

import { SNIFF_BYTES } from './file-type';

export const UPLOAD_TMP_DIR = join(tmpdir(), 'chat-uploads');

/**
 * Multipart uploads stream to a temporary file (never into memory) and are cut off at
 * `maxBytes`. Exactly one part, named "file"; anything else is rejected. The handler deletes the
 * temporary file when it is done, successful or not.
 */
type MulterOptions = NonNullable<Parameters<typeof FileInterceptor>[1]>;

export function uploadOptions(maxBytes: number, textFields = 0): MulterOptions {
  return {
    storage: diskStorage({
      destination: (_request, _file, callback) => {
        mkdir(UPLOAD_TMP_DIR, { recursive: true }).then(
          () => {
            callback(null, UPLOAD_TMP_DIR);
          },
          (error: unknown) => {
            callback(error as Error, UPLOAD_TMP_DIR);
          },
        );
      },
      filename: (_request, _file, callback) => {
        callback(null, randomUUID());
      },
    }),
    limits: { fileSize: maxBytes, files: 1, fields: textFields, parts: 1 + textFields, headerPairs: 50 },
  };
}

/** The first bytes of a file, for content type detection. */
export async function readHead(path: string): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export const MULTIPART_FILE_BODY: ApiBodyOptions = {
  schema: {
    type: 'object',
    required: ['file'],
    properties: { file: { type: 'string', format: 'binary' } },
  },
};
