import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { BlocksService } from '../users/blocks.service';
import type { MembershipContext } from './conversation-access.service';

/**
 * Whether a member may put something new into a conversation (a message, an edit, an upload).
 * In a direct conversation the other participant must be reachable: no block in either
 * direction, and not a deleted account. Groups have no such restriction.
 */
@Injectable()
export class PostingPolicy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly blocks: BlocksService,
  ) {}

  async assertCanPost(userId: string, membership: MembershipContext): Promise<void> {
    if (membership.type !== 'DIRECT' || membership.peerId === null) return;
    await this.blocks.assertNotBlocked(userId, membership.peerId);
    const peer = await this.prisma.user.findUnique({
      where: { id: membership.peerId },
      select: { status: true },
    });
    if (peer === null || peer.status === 'DEACTIVATED') {
      throw new AppException(
        HttpStatus.FORBIDDEN,
        ErrorCode.RECIPIENT_UNAVAILABLE,
        'This account no longer exists',
      );
    }
  }
}
