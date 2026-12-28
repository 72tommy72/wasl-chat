import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { DomainEvents } from '../common/events/domain-events';
import { PrismaService } from '../infrastructure/prisma/prisma.service';

/**
 * The single place that answers "is there a block between these users?".
 *
 * Every path that lets one user reach another — creating a DM, sending in a DM, adding to a group,
 * mentions, reactions, typing, presence, notifications — asks this service, so a block cannot be
 * bypassed by switching endpoint or transport (REST vs WebSocket).
 */
@Injectable()
export class BlocksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: DomainEvents,
  ) {}

  async block(blockerId: string, blockedId: string): Promise<void> {
    if (blockerId === blockedId) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.CANNOT_BLOCK_SELF,
        'You cannot block yourself',
      );
    }
    const target = await this.prisma.user.findUnique({
      where: { id: blockedId },
      select: { id: true },
    });
    if (target === null) {
      throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.USER_NOT_FOUND, 'User not found');
    }
    // Idempotent: blocking twice is not an error.
    const created = await this.prisma.userBlock.createMany({
      data: [{ blockerId, blockedId }],
      skipDuplicates: true,
    });
    if (created.count > 0) {
      this.events.publish('user.blocked', { blockerId, blockedId });
    }
  }

  async unblock(blockerId: string, blockedId: string): Promise<void> {
    const removed = await this.prisma.userBlock.deleteMany({ where: { blockerId, blockedId } });
    if (removed.count > 0) {
      this.events.publish('user.unblocked', { blockerId, blockedId });
    }
  }

  /** True if either user has blocked the other. */
  async isBlockedBetween(a: string, b: string): Promise<boolean> {
    if (a === b) return false;
    const block = await this.prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: a, blockedId: b },
          { blockerId: b, blockedId: a },
        ],
      },
      select: { blockerId: true },
    });
    return block !== null;
  }

  /** Users that `userId` blocked or was blocked by, for filtering fan-out lists. */
  async relatedBlocks(userId: string, candidates: readonly string[]): Promise<Set<string>> {
    if (candidates.length === 0) return new Set();
    const rows = await this.prisma.userBlock.findMany({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: [...candidates] } },
          { blockedId: userId, blockerId: { in: [...candidates] } },
        ],
      },
      select: { blockerId: true, blockedId: true },
    });
    return new Set(rows.map((row) => (row.blockerId === userId ? row.blockedId : row.blockerId)));
  }

  async assertNotBlocked(a: string, b: string): Promise<void> {
    if (await this.isBlockedBetween(a, b)) {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.USER_BLOCKED,
        'You cannot interact with this user',
      );
    }
  }
}
