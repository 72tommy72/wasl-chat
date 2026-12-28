import type { AttachmentKind } from '../generated/prisma/client';

const MB = 1024 * 1024;

/** Size limits per kind of file. The upload itself is cut off at the largest one. */
export const MAX_ATTACHMENT_BYTES: Record<AttachmentKind, number> = {
  IMAGE: 10 * MB,
  AUDIO: 25 * MB,
  VIDEO: 100 * MB,
  FILE: 25 * MB,
};

/** Posters a client uploads for its videos (re-encoded to a thumbnail). */
export const MAX_POSTER_BYTES = 10 * MB;

export const MAX_UPLOAD_BYTES = Math.max(...Object.values(MAX_ATTACHMENT_BYTES));

/** Uploads that were never attached to a message are deleted after this long. */
export const UNATTACHED_RETENTION_MS = 24 * 60 * 60 * 1000;
