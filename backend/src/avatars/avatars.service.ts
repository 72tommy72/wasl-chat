import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { HttpStatus, Injectable } from '@nestjs/common';

import { contentDisposition, detectFileType } from '../attachments/file-type';
import { readHead } from '../attachments/upload';
import type { AttachmentContent, UploadedFile } from '../attachments/attachments.service';
import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { ImageService } from '../media/image.service';
import { StorageObjectNotFoundError, StorageService } from '../storage/storage.service';
import { TimelineService } from '../timeline/timeline.service';
import { avatarUrlOf } from '../users/dto/user.dto';

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const AVATAR_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;

/**
 * Profile pictures of users and groups. Every upload is re-encoded to a 512×512 WebP (which also
 * strips all metadata) and stored under a new random key; the old file is deleted once the new
 * one is committed.
 */
@Injectable()
export class AvatarsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly timeline: TimelineService,
    private readonly storage: StorageService,
    private readonly images: ImageService,
    private readonly events: DomainEvents,
  ) {}

  async setUserAvatar(userId: string, file: UploadedFile): Promise<{ avatarUrl: string }> {
    const key = await this.store(file);
    let previous: string | null;
    try {
      previous = await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ avatar_key: string | null }[]>`
          SELECT avatar_key FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
        await tx.user.update({ where: { id: userId }, data: { avatarKey: key } });
        return rows[0]?.avatar_key ?? null;
      });
    } catch (error: unknown) {
      await this.storage.delete([key]);
      throw error;
    }
    this.orphan(previous);
    this.events.publish('user.profile-updated', { userId });
    return { avatarUrl: avatarUrlOf(key) ?? '' };
  }

  async removeUserAvatar(userId: string): Promise<void> {
    const previous = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ avatar_key: string | null }[]>`
        SELECT avatar_key FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
      await tx.user.update({ where: { id: userId }, data: { avatarKey: null } });
      return rows[0]?.avatar_key ?? null;
    });
    if (previous === null) return;
    this.orphan(previous);
    this.events.publish('user.profile-updated', { userId });
  }

  /** Groups only; admins and the owner. Leaves an "avatar changed" entry in the timeline. */
  async setGroupAvatar(
    userId: string,
    conversationId: string,
    file: UploadedFile,
  ): Promise<{ avatarUrl: string }> {
    // Authorize before doing any image work.
    await this.access.requireGroupRole(conversationId, userId, 'ADMIN');
    const key = await this.store(file);
    let previous: string | null;
    try {
      previous = await this.replaceGroupAvatar(userId, conversationId, key);
    } catch (error: unknown) {
      await this.storage.delete([key]);
      throw error;
    }
    this.orphan(previous);
    return { avatarUrl: avatarUrlOf(key) ?? '' };
  }

  async removeGroupAvatar(userId: string, conversationId: string): Promise<void> {
    await this.access.requireGroupRole(conversationId, userId, 'ADMIN');
    this.orphan(await this.replaceGroupAvatar(userId, conversationId, null));
  }

  /** Public by key: the key is random and changes with every upload (a capability URL). */
  async open(fileName: string): Promise<AttachmentContent> {
    if (!AVATAR_FILE_PATTERN.test(fileName)) throw avatarNotFound();
    try {
      const object = await this.storage.open(`avatars/${fileName}`);
      return {
        ...object,
        mimeType: 'image/webp',
        disposition: contentDisposition('inline', fileName),
      };
    } catch (error: unknown) {
      if (error instanceof StorageObjectNotFoundError) throw avatarNotFound();
      throw error;
    }
  }

  private async replaceGroupAvatar(
    userId: string,
    conversationId: string,
    key: string | null,
  ): Promise<string | null> {
    const previous = await this.prisma.$transaction(async (tx) => {
      await this.access.lock(tx, conversationId);
      await this.access.requireGroupRole(conversationId, userId, 'ADMIN', tx);
      const current = await tx.conversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { avatarKey: true },
      });
      if (current.avatarKey === key) return current.avatarKey;
      await tx.conversation.update({ where: { id: conversationId }, data: { avatarKey: key } });
      await this.timeline.appendSystem(tx, conversationId, userId, { event: 'avatar_changed' });
      return current.avatarKey;
    });
    if (previous !== key) {
      this.events.publish('conversation.updated', {
        conversationId,
        actorId: userId,
        changes: ['avatar'],
      });
    }
    return previous === key ? null : previous;
  }

  private async store(file: UploadedFile): Promise<string> {
    try {
      const detected = detectFileType(await readHead(file.path), file.originalname);
      if (detected?.kind !== 'IMAGE') {
        throw new AppException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ErrorCode.UNSUPPORTED_FILE_TYPE,
          'Avatars must be JPEG, PNG, GIF or WebP images',
        );
      }
      if (file.size > MAX_AVATAR_BYTES) {
        throw new AppException(
          HttpStatus.PAYLOAD_TOO_LARGE,
          ErrorCode.FILE_TOO_LARGE,
          `Avatars can be at most ${String(MAX_AVATAR_BYTES / (1024 * 1024))} MB`,
        );
      }
      const key = `avatars/${randomUUID()}.webp`;
      await this.storage.putBuffer(key, await this.images.avatar(file.path));
      return key;
    } finally {
      await rm(file.path, { force: true });
    }
  }

  private orphan(key: string | null): void {
    if (key !== null) this.events.publish('storage.orphaned', { keys: [key] });
  }
}

function avatarNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Avatar not found');
}
