import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';

import { HttpStatus, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import type { EnvironmentVariables } from '../config/env.validation';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobQueues } from '../jobs/job-queues.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { ImageService } from '../media/image.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import {
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  isTimeIdCursor,
  toPage,
  type Page,
} from '../common/pagination/cursor';
import type { AttachmentKind } from '../generated/prisma/client';
import type { AttachmentDto, SharedMediaDto } from '../messages/dto/message.dto';
import { MetricsService } from '../observability/metrics.service';
import { ATTACHMENT_SELECT, attachmentPath, toAttachmentDto } from '../messages/message.mapper';
import {
  StorageObjectNotFoundError,
  StorageService,
  type ByteRange,
  type StoredObject,
} from '../storage/storage.service';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_POSTER_BYTES,
  UNATTACHED_RETENTION_MS,
} from './attachment.policy';
import { contentDisposition, detectFileType, safeFileName } from './file-type';
import { MalwareScanner, type ScanResult } from './malware-scanner';
import { refineMedia } from './media-type';
import { readHead } from './upload';

const PURGE_BATCH = 500;

/** A finished multipart upload, stored in a temporary file by multer. */
export interface UploadedFile {
  path: string;
  originalname: string;
  size: number;
}

/** A download that passed authorization, before anything is read from storage. */
export interface DownloadTarget {
  key: string;
  mimeType: string;
  /** Ready-made Content-Disposition header. */
  disposition: string;
  /** Size of the stored object when known (originals); null for derived files (thumbnails). */
  sizeBytes: number | null;
  /** Strong entity tag (originals only). */
  etag: string | null;
}

export interface AttachmentContent {
  stream: Readable;
  sizeBytes: number;
  mimeType: string;
  /** Ready-made Content-Disposition header. */
  disposition: string;
}

/**
 * Uploads, downloads and housekeeping of message attachments.
 *
 * Upload pipeline: membership → type from magic bytes (allowlist) → per-kind size limit →
 * images re-encoded (metadata stripped) → stored under a random server-generated key → row
 * created → thumbnail generated in the background. An upload is private to its uploader until it
 * is attached to a message; then every member of the conversation can download it through
 * short-lived signed URLs.
 */
@Injectable()
export class AttachmentsService implements OnModuleInit {
  private readonly quotaBytes: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly storage: StorageService,
    private readonly images: ImageService,
    private readonly signer: MediaUrlSigner,
    private readonly events: DomainEvents,
    private readonly queues: JobQueues,
    private readonly handlers: JobHandlers,
    private readonly scanner: MalwareScanner,
    private readonly logger: PinoLogger,
    config: ConfigService<EnvironmentVariables, true>,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    this.logger.setContext(AttachmentsService.name);
    this.quotaBytes = config.get('STORAGE_QUOTA_BYTES', { infer: true });
  }

  onModuleInit(): void {
    this.handlers.register('media', 'thumbnail', ({ attachmentId }) =>
      this.generateThumbnail(attachmentId),
    );
    this.handlers.register('maintenance', 'purge-unattached', async () => {
      while ((await this.purgeUnattached()) === PURGE_BATCH);
    });
  }

  async upload(userId: string, conversationId: string, file: UploadedFile): Promise<AttachmentDto> {
    try {
      const membership = await this.access.requireMember(conversationId, userId);
      await this.posting.assertCanPost(userId, membership);

      const candidate = detectFileType(await readHead(file.path), file.originalname);
      const media =
        candidate === null || file.size === 0 ? null : await refineMedia(file.path, candidate);
      if (media === null) throw unsupportedType();
      const { detected, durationMs } = media;
      const limit = MAX_ATTACHMENT_BYTES[detected.kind];
      if (file.size > limit) throw fileTooLarge(limit);
      // Images are decoded and re-encoded below, which no payload survives; everything else is
      // stored as uploaded, so it is scanned first.
      if (detected.kind !== 'IMAGE') await this.assertClean(userId, file.path);

      let { width, height } = media;
      let data: Buffer | null = null;
      if (detected.kind === 'IMAGE') {
        const image = await this.images.normalise(file.path, detected.mimeType);
        ({ width, height, data } = image);
      }

      const now = new Date();
      const storageKey = `attachments/${now.getUTCFullYear().toString()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}`;
      const sha256 = data === null ? await hashFile(file.path) : sha256Of(data);
      const sizeBytes = data === null ? file.size : data.length;
      await this.assertQuota(userId, sizeBytes);
      await (data === null
        ? this.storage.putFile(storageKey, file.path)
        : this.storage.putBuffer(storageKey, data));

      let attachment;
      try {
        attachment = await this.prisma.attachment.create({
          data: {
            conversationId,
            uploaderId: userId,
            kind: detected.kind,
            mimeType: detected.mimeType,
            fileName: safeFileName(file.originalname, detected),
            sizeBytes,
            sha256,
            storageKey,
            width,
            height,
            durationMs,
          },
          select: ATTACHMENT_SELECT,
        });
      } catch (error: unknown) {
        await this.storage.delete([storageKey]);
        throw error;
      }

      if (detected.kind === 'IMAGE') this.scheduleThumbnail(attachment.id);
      return toAttachmentDto(attachment, this.signer, now);
    } finally {
      await rm(file.path, { force: true });
    }
  }

  /** Metadata with fresh download URLs. */
  async get(userId: string, attachmentId: string): Promise<AttachmentDto> {
    const attachment = await this.findReadable(userId, attachmentId);
    return toAttachmentDto(attachment, this.signer);
  }

  /**
   * Everything shared in a conversation (pictures, videos, audio, files), newest first. Follows the
   * same visibility rules as the timeline: only members, nothing from before "clear chat", nothing
   * deleted, expired or hidden by the caller.
   */
  async listShared(
    userId: string,
    conversationId: string,
    query: { kind?: AttachmentKind[]; cursor?: string },
    limit = DEFAULT_PAGE_SIZE,
  ): Promise<Page<SharedMediaDto>> {
    const membership = await this.access.requireMember(conversationId, userId);
    const after =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, isTimeIdCursor);
    const now = new Date();
    const rows = await this.prisma.attachment.findMany({
      where: {
        conversationId,
        status: 'READY',
        ...(query.kind === undefined ? {} : { kind: { in: query.kind } }),
        message: {
          is: {
            deletedAt: null,
            seq: { gt: membership.clearedSeq },
            hiddenBy: { none: { userId } },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        },
        ...(after === undefined
          ? {}
          : {
              OR: [
                { createdAt: { lt: new Date(after.t) } },
                { createdAt: new Date(after.t), id: { lt: after.i } },
              ],
            }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        ...ATTACHMENT_SELECT,
        createdAt: true,
        message: { select: { id: true, seq: true, senderId: true, createdAt: true } },
      },
    });
    return toPage(
      rows,
      limit,
      (row) => {
        // The filter above guarantees a message; the type system cannot know that.
        const message = row.message ?? { id: '', seq: 0, senderId: '', createdAt: row.createdAt };
        return {
          ...toAttachmentDto(row, this.signer, now),
          messageId: message.id,
          messageSeq: message.seq,
          senderId: message.senderId,
          sentAt: message.createdAt,
        };
      },
      (row) => ({ t: row.createdAt.toISOString(), i: row.id }),
    );
  }

  /**
   * Sets the poster image of an unsent video upload (the client renders one frame, as chat apps
   * do; the server does not decode video). The image is re-encoded like any thumbnail.
   */
  async setPoster(
    userId: string,
    attachmentId: string,
    file: UploadedFile,
  ): Promise<AttachmentDto> {
    try {
      const attachment = await this.prisma.attachment.findFirst({
        where: { id: attachmentId, uploaderId: userId, messageId: null },
        select: { kind: true, thumbnailKey: true },
      });
      if (attachment === null) throw attachmentNotFound();
      if (attachment.kind !== 'VIDEO') {
        throw new AppException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ErrorCode.UNSUPPORTED_FILE_TYPE,
          'Only video attachments take a poster image',
        );
      }
      const detected = detectFileType(await readHead(file.path), file.originalname);
      if (detected?.kind !== 'IMAGE') throw unsupportedType();
      if (file.size > MAX_POSTER_BYTES) throw fileTooLarge(MAX_POSTER_BYTES);
      // Decodes fully (pixel limit, corrupt files) before the thumbnail is made.
      await this.images.normalise(file.path, detected.mimeType);
      const thumbnailKey = `thumbnails/${randomUUID()}.webp`;
      await this.storage.putBuffer(thumbnailKey, await this.images.thumbnail(file.path));
      const updated = await this.prisma.attachment.updateMany({
        where: { id: attachmentId, messageId: null, thumbnailKey: attachment.thumbnailKey },
        data: { thumbnailKey },
      });
      if (updated.count === 0) {
        // Sent, discarded or given another poster meanwhile.
        await this.storage.delete([thumbnailKey]);
        throw attachmentNotFound();
      }
      if (attachment.thumbnailKey !== null) {
        this.events.publish('storage.orphaned', { keys: [attachment.thumbnailKey] });
      }
      return await this.get(userId, attachmentId);
    } finally {
      await rm(file.path, { force: true });
    }
  }

  /** Cancels an upload that is not attached to a message yet. */
  async discard(userId: string, attachmentId: string): Promise<void> {
    const attachment = await this.prisma.attachment.findFirst({
      where: { id: attachmentId, uploaderId: userId, messageId: null },
      select: { storageKey: true, thumbnailKey: true },
    });
    if (attachment === null) throw attachmentNotFound();
    const deleted = await this.prisma.attachment.deleteMany({
      where: { id: attachmentId, messageId: null },
    });
    if (deleted.count > 0) this.publishOrphaned([attachment]);
  }

  /**
   * Resolves a download authorized by a signed URL. The signature covers the exact path, so it
   * cannot be replayed for another attachment or variant. Nothing is read from storage yet: the
   * caller first applies conditional and range headers (`openDownload`).
   */
  async signedDownload(
    attachmentId: string,
    variant: 'content' | 'thumbnail',
    exp: unknown,
    sig: unknown,
  ): Promise<DownloadTarget> {
    if (!this.signer.verify(attachmentPath(attachmentId, variant), exp, sig)) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MEDIA_LINK_INVALID,
        'This link is invalid or has expired; request the message again for a fresh one',
      );
    }
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: {
        storageKey: true,
        thumbnailKey: true,
        mimeType: true,
        kind: true,
        fileName: true,
        sizeBytes: true,
        sha256: true,
        message: { select: { expiresAt: true } },
      },
    });
    const key = variant === 'content' ? attachment?.storageKey : attachment?.thumbnailKey;
    if (attachment === null || key === undefined || key === null) throw attachmentNotFound();
    // A disappearing message is gone at `expires_at`, even before the purge job removes it.
    if (isExpired(attachment.message?.expiresAt)) throw attachmentNotFound();

    if (variant === 'thumbnail') {
      return {
        key,
        mimeType: 'image/webp',
        disposition: contentDisposition('inline', attachment.fileName),
        sizeBytes: null,
        etag: null,
      };
    }
    const inline =
      attachment.kind === 'IMAGE' || attachment.kind === 'VIDEO' || attachment.kind === 'AUDIO';
    return {
      key,
      mimeType: attachment.mimeType,
      disposition: contentDisposition(inline ? 'inline' : 'attachment', attachment.fileName),
      sizeBytes: attachment.sizeBytes,
      // Stored bytes never change for a key: their hash is a strong validator.
      etag: `"${attachment.sha256}"`,
    };
  }

  /** Opens a resolved download, or the requested byte range of it. */
  async openDownload(target: DownloadTarget, range?: ByteRange): Promise<StoredObject> {
    try {
      return await this.storage.open(target.key, range);
    } catch (error: unknown) {
      if (error instanceof StorageObjectNotFoundError) throw attachmentNotFound();
      throw error;
    }
  }

  /**
   * Copies attachments into another conversation for a forwarded message. The copies are new
   * uploads of the forwarder (unattached, so the send links them as usual).
   */
  async copyForForward(
    userId: string,
    sourceMessageId: string,
    targetConversationId: string,
  ): Promise<string[]> {
    const sources = await this.prisma.attachment.findMany({
      where: { messageId: sourceMessageId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (sources.length === 0) return [];
    // A forward stores a copy, so it counts against the forwarder's quota.
    await this.assertQuota(
      userId,
      sources.reduce((total, { sizeBytes }) => total + sizeBytes, 0),
    );
    const copies: string[] = [];
    for (const source of sources) {
      const storageKey = `attachments/forwarded/${randomUUID()}`;
      const thumbnailKey =
        source.thumbnailKey === null ? null : `thumbnails/forwarded/${randomUUID()}.webp`;
      await this.storage.copy(source.storageKey, storageKey);
      if (source.thumbnailKey !== null && thumbnailKey !== null) {
        await this.storage.copy(source.thumbnailKey, thumbnailKey);
      }
      const copy = await this.prisma.attachment.create({
        data: {
          conversationId: targetConversationId,
          uploaderId: userId,
          kind: source.kind,
          status: source.status,
          mimeType: source.mimeType,
          fileName: source.fileName,
          sizeBytes: source.sizeBytes,
          sha256: source.sha256,
          storageKey,
          thumbnailKey,
          width: source.width,
          height: source.height,
          durationMs: source.durationMs,
        },
        select: { id: true },
      });
      copies.push(copy.id);
    }
    return copies;
  }

  /** Housekeeping: uploads never attached to a message within the retention period. */
  async purgeUnattached(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - UNATTACHED_RETENTION_MS);
    const stale = await this.prisma.attachment.findMany({
      where: { messageId: null, createdAt: { lt: cutoff } },
      select: { id: true, storageKey: true, thumbnailKey: true },
      take: PURGE_BATCH,
    });
    if (stale.length === 0) return 0;
    await this.prisma.attachment.deleteMany({
      where: { id: { in: stale.map(({ id }) => id) }, messageId: null },
    });
    this.publishOrphaned(stale);
    return stale.length;
  }

  /** Creates the thumbnail of an image attachment. Idempotent; safe to retry. */
  async generateThumbnail(attachmentId: string): Promise<void> {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: { kind: true, storageKey: true, thumbnailKey: true },
    });
    if (attachment?.kind !== 'IMAGE' || attachment.thumbnailKey !== null) return;

    const object = await this.storage.open(attachment.storageKey);
    const thumbnail = await this.images.thumbnail(await streamToBuffer(object.stream));
    const thumbnailKey = `thumbnails/${randomUUID()}.webp`;
    await this.storage.putBuffer(thumbnailKey, thumbnail);
    const updated = await this.prisma.attachment.updateMany({
      where: { id: attachmentId, thumbnailKey: null },
      data: { thumbnailKey },
    });
    // Deleted meanwhile, or another worker was faster: drop this copy.
    if (updated.count === 0) await this.storage.delete([thumbnailKey]);
  }

  /** A durable `media` job (deduplicated per attachment); in-process if Redis is unreachable. */
  private scheduleThumbnail(attachmentId: string): void {
    void this.queues
      .add('media', 'thumbnail', { attachmentId }, { jobId: `thumbnail-${attachmentId}` })
      .then((queued) => {
        if (queued) return;
        this.generateThumbnail(attachmentId).catch((error: unknown) => {
          this.logger.warn({ err: error, attachmentId }, 'Thumbnail generation failed');
        });
      });
  }

  private async assertClean(userId: string, path: string): Promise<void> {
    if (!this.scanner.enabled) return;
    let result: ScanResult;
    try {
      result = await this.scanner.scan(path);
    } catch (error: unknown) {
      this.metrics?.malwareScans.inc({ outcome: 'unavailable' });
      this.logger.warn({ err: error }, 'Upload refused: malware scanner unavailable');
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.SCAN_UNAVAILABLE,
        'Files cannot be checked right now; try again in a moment',
      );
    }
    this.metrics?.malwareScans.inc({ outcome: result.clean ? 'clean' : 'infected' });
    if (result.clean) return;
    this.logger.warn(
      { event: 'malware_detected', userId, signature: result.signature },
      'Upload refused: malware detected',
    );
    throw new AppException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.MALWARE_DETECTED,
      'This file was refused because it contains malware',
    );
  }

  /**
   * Per-user storage quota over every attachment row the user uploaded (sent or not). Soft
   * under concurrency: parallel uploads can each pass the check, so the overshoot is bounded by
   * the number of in-flight uploads times the largest file.
   */
  private async assertQuota(userId: string, incomingBytes: number): Promise<void> {
    if (this.quotaBytes === 0) return;
    const { _sum } = await this.prisma.attachment.aggregate({
      where: { uploaderId: userId },
      _sum: { sizeBytes: true },
    });
    const used = _sum.sizeBytes ?? 0;
    if (used + incomingBytes > this.quotaBytes) {
      throw new AppException(
        HttpStatus.PAYLOAD_TOO_LARGE,
        ErrorCode.STORAGE_QUOTA_EXCEEDED,
        'Your storage quota is full; delete messages with attachments to free space',
        [
          {
            field: 'file',
            rule: 'quota',
            message: `${String(used)} of ${String(this.quotaBytes)} bytes used`,
          },
        ],
      );
    }
  }

  private async findReadable(userId: string, attachmentId: string) {
    const attachment = await this.prisma.attachment.findUnique({
      where: { id: attachmentId },
      select: {
        ...ATTACHMENT_SELECT,
        conversationId: true,
        uploaderId: true,
        messageId: true,
        message: { select: { expiresAt: true } },
      },
    });
    if (attachment === null || isExpired(attachment.message?.expiresAt)) {
      throw attachmentNotFound();
    }
    // Before it is sent, an upload belongs to its uploader alone.
    if (attachment.messageId === null && attachment.uploaderId !== userId) {
      throw attachmentNotFound();
    }
    if (!(await this.access.isMember(attachment.conversationId, userId))) {
      throw attachmentNotFound();
    }
    return attachment;
  }

  private publishOrphaned(rows: { storageKey: string; thumbnailKey: string | null }[]): void {
    const keys = rows.flatMap(({ storageKey, thumbnailKey }) =>
      thumbnailKey === null ? [storageKey] : [storageKey, thumbnailKey],
    );
    if (keys.length > 0) this.events.publish('storage.orphaned', { keys });
  }
}

function isExpired(expiresAt: Date | null | undefined, now = new Date()): boolean {
  return expiresAt !== null && expiresAt !== undefined && expiresAt <= now;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const sha256Of = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function attachmentNotFound(): AppException {
  return new AppException(
    HttpStatus.NOT_FOUND,
    ErrorCode.ATTACHMENT_NOT_FOUND,
    'Attachment not found',
  );
}

function unsupportedType(): AppException {
  return new AppException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    ErrorCode.UNSUPPORTED_FILE_TYPE,
    'This file type is not supported',
  );
}

function fileTooLarge(limit: number): AppException {
  return new AppException(
    HttpStatus.PAYLOAD_TOO_LARGE,
    ErrorCode.FILE_TOO_LARGE,
    `Files of this type can be at most ${String(limit / (1024 * 1024))} MB`,
  );
}
