import { Injectable } from '@nestjs/common';

import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { BlocksService } from './blocks.service';

/**
 * Contacts: users who share at least one conversation and have no block between them (either
 * direction). Activity signals — online status, last seen — are visible to contacts only, so a
 * stranger cannot probe when someone is around.
 */
@Injectable()
export class ContactsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly blocks: BlocksService,
  ) {}

  /** The subset of `userIds` the viewer may see activity of (the viewer included). */
  async visibleTo(viewerId: string, userIds: readonly string[]): Promise<string[]> {
    const candidates = [...new Set(userIds)].filter((id) => id !== viewerId);
    if (candidates.length === 0) return userIds.includes(viewerId) ? [viewerId] : [];

    const [contacts, blocked] = await Promise.all([
      this.prisma.conversationMember.findMany({
        where: {
          userId: { in: candidates },
          conversation: { members: { some: { userId: viewerId } } },
        },
        select: { userId: true },
        distinct: ['userId'],
      }),
      this.blocks.relatedBlocks(viewerId, candidates),
    ]);
    const visible = contacts.map(({ userId }) => userId).filter((id) => !blocked.has(id));
    return userIds.includes(viewerId) ? [viewerId, ...visible] : visible;
  }

  async isContact(viewerId: string, userId: string): Promise<boolean> {
    return (await this.visibleTo(viewerId, [userId])).includes(userId);
  }
}
