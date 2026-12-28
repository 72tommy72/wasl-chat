import { Injectable } from '@nestjs/common';

import type { ConversationType } from '../generated/prisma/client';
import { PrismaService } from '../infrastructure/prisma/prisma.service';
import { BlocksService } from './blocks.service';

export interface ReceiptVisibility {
  /** A block either way: nothing about these readers is shown (activity is private). */
  blocked: Set<string>;
  /** Read positions are hidden (shown as delivered at most): blocked, or receipts turned off. */
  readHidden: Set<string>;
}

/**
 * Who may see whose read receipts. The relation is symmetric, so the same answer serves "may
 * the viewer see these readers" and "may these recipients see the reader":
 * - a block in either direction hides everything;
 * - in a direct conversation, read receipts turned off by either person hide read positions
 *   both ways (as in WhatsApp: whoever turns them off stops seeing others' too);
 * - in groups, read receipts are always shared.
 */
@Injectable()
export class ReadReceiptPolicy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly blocks: BlocksService,
  ) {}

  async visibility(
    viewerId: string,
    conversationType: ConversationType,
    readerIds: readonly string[],
  ): Promise<ReceiptVisibility> {
    const others = readerIds.filter((id) => id !== viewerId);
    const blocked = await this.blocks.relatedBlocks(viewerId, others);
    const readHidden = new Set(blocked);
    if (conversationType === 'DIRECT' && others.length > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: [viewerId, ...others] }, readReceipts: false },
        select: { id: true },
      });
      const off = new Set(users.map(({ id }) => id));
      for (const id of others) {
        if (off.has(viewerId) || off.has(id)) readHidden.add(id);
      }
    }
    return { blocked, readHidden };
  }
}
