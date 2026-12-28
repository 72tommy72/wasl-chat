import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { HttpStatus, Injectable, type OnModuleInit } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import type { AttachmentContent, UploadedFile } from '../attachments/attachments.service';
import { contentDisposition, detectFileType } from '../attachments/file-type';
import { readHead } from '../attachments/upload';
import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { JobHandlers } from '../jobs/job-workers.service';
import { ImageService } from '../media/image.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import { StorageObjectNotFoundError, StorageService } from '../storage/storage.service';
import { BlocksService } from '../users/blocks.service';
import { ContactsService } from '../users/contacts.service';
import { PUBLIC_USER_SELECT, toPublicUserDto } from '../users/dto/user.dto';
import type { StoryDto, StoryGroupDto, StoryViewerDto } from './stories.dto';

export const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MAX_STORY_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_ACTIVE_STORIES = 30;
const MAX_CONTACTS_IN_FEED = 1000;
const MAX_VIEWERS_LISTED = 300;
const PURGE_BATCH = 500;

const STORY_SELECT = {
  id: true,
  userId: true,
  text: true,
  mediaKey: true,
  width: true,
  height: true,
  createdAt: true,
  expiresAt: true,
} as const satisfies Prisma.StorySelect;

type StoryRow = Prisma.StoryGetPayload<{ select: typeof STORY_SELECT }>;

const mediaPath = (storyId: string): string => `/api/v1/stories/${storyId}/media`;

/**
 * Stories: a photo or a short text visible for 24 hours to the people the author shares a
 * conversation with (blocks hide both ways). Photos are re-encoded (metadata stripped) and
 * served through signed URLs like attachments. Expired stories are filtered out of every read
 * at once and deleted, files included, by an hourly job.
 */
@Injectable()
export class StoriesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly contacts: ContactsService,
    private readonly blocks: BlocksService,
    private readonly storage: StorageService,
    private readonly images: ImageService,
    private readonly signer: MediaUrlSigner,
    private readonly events: DomainEvents,
    private readonly handlers: JobHandlers,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(StoriesService.name);
  }

  onModuleInit(): void {
    this.handlers.register('maintenance', 'purge-expired-stories', async () => {
      const removed = await this.purgeExpired();
      if (removed > 0) this.logger.info({ event: 'stories_purged', removed }, 'Stories purged');
    });
  }

  async createText(userId: string, text: string): Promise<StoryDto> {
    await this.assertRoom(userId);
    const row = await this.prisma.story.create({
      data: { userId, text, expiresAt: new Date(Date.now() + STORY_LIFETIME_MS) },
      select: STORY_SELECT,
    });
    return this.toDto(row, true, 0);
  }

  async createPhoto(userId: string, file: UploadedFile, caption?: string): Promise<StoryDto> {
    try {
      await this.assertRoom(userId);
      const detected = detectFileType(await readHead(file.path), file.originalname);
      if (detected?.kind !== 'IMAGE') {
        throw new AppException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          ErrorCode.UNSUPPORTED_FILE_TYPE,
          'Stories take JPEG, PNG, GIF or WebP photos',
        );
      }
      if (file.size > MAX_STORY_PHOTO_BYTES) {
        throw new AppException(
          HttpStatus.PAYLOAD_TOO_LARGE,
          ErrorCode.FILE_TOO_LARGE,
          `Photos can be at most ${String(MAX_STORY_PHOTO_BYTES / (1024 * 1024))} MB`,
        );
      }
      const image = await this.images.story(file.path);
      const mediaKey = `stories/${randomUUID()}.webp`;
      await this.storage.putBuffer(mediaKey, image.data);
      try {
        const row = await this.prisma.story.create({
          data: {
            userId,
            mediaKey,
            text: caption === undefined || caption === '' ? null : caption,
            width: image.width,
            height: image.height,
            expiresAt: new Date(Date.now() + STORY_LIFETIME_MS),
          },
          select: STORY_SELECT,
        });
        return this.toDto(row, true, 0);
      } catch (error: unknown) {
        await this.storage.delete([mediaKey]);
        throw error;
      }
    } finally {
      await rm(file.path, { force: true });
    }
  }

  /** My stories and those of the people I share a conversation with, grouped by person. */
  async feed(userId: string): Promise<StoryGroupDto[]> {
    const now = new Date();
    const members = await this.prisma.conversationMember.findMany({
      where: { userId: { not: userId }, conversation: { members: { some: { userId } } } },
      select: { userId: true },
      distinct: ['userId'],
      take: MAX_CONTACTS_IN_FEED,
    });
    const candidates = members.map((member) => member.userId);
    const blocked = await this.blocks.relatedBlocks(userId, candidates);
    const authors = [userId, ...candidates.filter((id) => !blocked.has(id))];

    const rows = await this.prisma.story.findMany({
      where: { userId: { in: authors }, expiresAt: { gt: now }, user: { status: 'ACTIVE' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        ...STORY_SELECT,
        user: { select: PUBLIC_USER_SELECT },
        views: { where: { viewerId: userId }, select: { viewerId: true } },
        _count: { select: { views: true } },
      },
    });

    const groups = new Map<string, StoryGroupDto>();
    for (const row of rows) {
      const viewed = row.userId === userId || row.views.length > 0;
      const story = this.toDto(row, viewed, row.userId === userId ? row._count.views : null, now);
      const group = groups.get(row.userId);
      if (group === undefined) {
        groups.set(row.userId, {
          user: toPublicUserDto(row.user, { hideLastSeen: true }),
          stories: [story],
          hasUnviewed: !viewed,
          latestAt: row.createdAt,
        });
      } else {
        group.stories.push(story);
        group.hasUnviewed ||= !viewed;
        group.latestAt = row.createdAt;
      }
    }
    return [...groups.values()].sort((a, b) => {
      if (a.user.id === userId) return -1;
      if (b.user.id === userId) return 1;
      if (a.hasUnviewed !== b.hasUnviewed) return a.hasUnviewed ? -1 : 1;
      return b.latestAt.getTime() - a.latestAt.getTime();
    });
  }

  /** Records that I saw a story (once; the author's own views do not count). */
  async markViewed(userId: string, storyId: string): Promise<void> {
    const story = await this.visibleStory(userId, storyId);
    if (story.userId === userId) return;
    await this.prisma.storyView.createMany({
      data: [{ storyId, viewerId: userId }],
      skipDuplicates: true,
    });
  }

  async viewers(userId: string, storyId: string): Promise<StoryViewerDto[]> {
    const story = await this.prisma.story.findFirst({
      where: { id: storyId, userId, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (story === null) throw storyNotFound();
    const rows = await this.prisma.storyView.findMany({
      where: { storyId },
      orderBy: { viewedAt: 'desc' },
      take: MAX_VIEWERS_LISTED,
      select: { viewedAt: true, viewer: { select: PUBLIC_USER_SELECT } },
    });
    return rows.map((row) => ({
      user: toPublicUserDto(row.viewer, { hideLastSeen: true }),
      viewedAt: row.viewedAt,
    }));
  }

  async delete(userId: string, storyId: string): Promise<void> {
    const story = await this.prisma.story.findFirst({
      where: { id: storyId, userId },
      select: { id: true, mediaKey: true },
    });
    if (story === null) throw storyNotFound();
    await this.prisma.story.delete({ where: { id: storyId } });
    if (story.mediaKey !== null) {
      this.events.publish('storage.orphaned', { keys: [story.mediaKey] });
    }
  }

  /** The photo, for a signed URL taken from a feed response. */
  async openMedia(storyId: string, exp: unknown, sig: unknown): Promise<AttachmentContent> {
    if (!this.signer.verify(mediaPath(storyId), exp, sig)) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MEDIA_LINK_INVALID,
        'This link is invalid or has expired',
      );
    }
    const story = await this.prisma.story.findFirst({
      where: { id: storyId, expiresAt: { gt: new Date() }, mediaKey: { not: null } },
      select: { mediaKey: true },
    });
    if (story === null || story.mediaKey === null) throw storyNotFound();
    try {
      const object = await this.storage.open(story.mediaKey);
      return {
        ...object,
        mimeType: 'image/webp',
        disposition: contentDisposition('inline', `${storyId}.webp`),
      };
    } catch (error: unknown) {
      if (error instanceof StorageObjectNotFoundError) throw storyNotFound();
      throw error;
    }
  }

  /** Deletes stories past their 24 hours, and their photos. Returns how many went. */
  async purgeExpired(now = new Date()): Promise<number> {
    let total = 0;
    for (;;) {
      const batch = await this.prisma.story.findMany({
        where: { expiresAt: { lte: now } },
        take: PURGE_BATCH,
        select: { id: true, mediaKey: true },
      });
      if (batch.length === 0) return total;
      await this.prisma.story.deleteMany({ where: { id: { in: batch.map((story) => story.id) } } });
      const keys = batch.flatMap((story) => (story.mediaKey === null ? [] : [story.mediaKey]));
      if (keys.length > 0) this.events.publish('storage.orphaned', { keys });
      total += batch.length;
      if (batch.length < PURGE_BATCH) return total;
    }
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────────────────

  private async assertRoom(userId: string): Promise<void> {
    const active = await this.prisma.story.count({
      where: { userId, expiresAt: { gt: new Date() } },
    });
    if (active >= MAX_ACTIVE_STORIES) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.CONFLICT,
        `You can have at most ${String(MAX_ACTIVE_STORIES)} active stories`,
      );
    }
  }

  /** A story the user may see: theirs, or a contact's that has not expired. */
  private async visibleStory(userId: string, storyId: string): Promise<{ userId: string }> {
    const story = await this.prisma.story.findFirst({
      where: { id: storyId, expiresAt: { gt: new Date() } },
      select: { userId: true },
    });
    if (story === null) throw storyNotFound();
    if (story.userId !== userId && !(await this.contacts.isContact(userId, story.userId))) {
      throw storyNotFound();
    }
    return story;
  }

  private toDto(
    row: StoryRow,
    viewed: boolean,
    viewCount: number | null,
    now = new Date(),
  ): StoryDto {
    return {
      id: row.id,
      userId: row.userId,
      text: row.text,
      mediaUrl: row.mediaKey === null ? null : this.signer.sign(mediaPath(row.id), now.getTime()),
      width: row.width,
      height: row.height,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      viewed,
      viewCount,
    };
  }
}

function storyNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Story not found');
}
