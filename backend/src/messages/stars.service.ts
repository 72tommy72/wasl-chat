import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { MediaUrlSigner } from '../media/media-url.signer';
import type { MessageDto } from './dto/message.dto';
import { MESSAGE_SELECT, notExpired, shownTo, toMessageDto } from './message.mapper';

const MAX_STARS = 1000;

/** Private favourites: starring a message is visible only to the person who did it. */
@Injectable()
export class StarsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ConversationAccessService,
    private readonly signer: MediaUrlSigner,
  ) {}

  async star(userId: string, messageId: string): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { conversationId: true, seq: true, deletedAt: true },
    });
    if (message === null || message.deletedAt !== null) throw messageNotFound();
    const membership = await this.access.requireMember(message.conversationId, userId);
    if (message.seq <= membership.clearedSeq) throw messageNotFound();
    const count = await this.prisma.starredMessage.count({ where: { userId } });
    if (count >= MAX_STARS) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.CONFLICT,
        `You can star at most ${String(MAX_STARS)} messages`,
      );
    }
    await this.prisma.starredMessage.createMany({
      data: [{ userId, messageId }],
      skipDuplicates: true,
    });
  }

  async unstar(userId: string, messageId: string): Promise<void> {
    await this.prisma.starredMessage.deleteMany({ where: { userId, messageId } });
  }

  async ids(userId: string): Promise<string[]> {
    const rows = await this.prisma.starredMessage.findMany({
      where: { userId },
      select: { messageId: true },
      take: MAX_STARS,
    });
    return rows.map((row) => row.messageId);
  }

  /** Newest star first, only from chats I am still in and that are not cleared or expired. */
  async list(userId: string): Promise<MessageDto[]> {
    const now = new Date();
    const memberships = await this.prisma.conversationMember.findMany({
      where: { userId },
      select: { conversationId: true, clearedSeq: true },
    });
    const rows = await this.prisma.starredMessage.findMany({
      where: {
        userId,
        message: {
          AND: [
            notExpired(now),
            {
              OR: memberships.map((m) => ({
                conversationId: m.conversationId,
                seq: { gt: m.clearedSeq },
              })),
            },
            shownTo(userId, 0),
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { message: { select: MESSAGE_SELECT } },
    });
    return rows.map(({ message }) => toMessageDto(userId, message, this.signer, now));
  }
}

function messageNotFound(): AppException {
  return new AppException(HttpStatus.NOT_FOUND, ErrorCode.MESSAGE_NOT_FOUND, 'Message not found');
}
