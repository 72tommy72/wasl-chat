import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';

import { ConversationAccessService } from '../conversations/conversation-access.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { BlocksService } from '../users/blocks.service';
import { RealtimeEmitter } from './realtime.emitter';
import { ServerEvent } from './realtime.types';

/**
 * Clients repeat `typing.start` every few seconds while the user types; recipients drop the
 * indicator if it is not refreshed within ~5 s, and when a message from that user arrives.
 *
 * - At most one "typing" per user and conversation is broadcast per window (throttle key),
 *   whatever the client sends.
 * - "Stopped typing" is broadcast only after a broadcast "typing" (active key), so repeated
 *   `typing.stop` events, or start/stop pairs, cannot be used to flood a group: at most two
 *   broadcasts per user, conversation and window.
 */
export const TYPING_THROTTLE_MS = 3_000;
/** How long a user counts as typing after their last `typing.start`. */
export const TYPING_ACTIVE_MS = 6_000;

// One hash tag per pair: both keys live in the same slot, so the script also works on a cluster.
const throttleKey = (conversationId: string, userId: string): string =>
  `typing:{${conversationId}:${userId}}:throttle`;
const activeKey = (conversationId: string, userId: string): string =>
  `typing:{${conversationId}:${userId}}:active`;

/**
 * Takes the throttle key; only if that succeeds (a broadcast will follow), marks the user as
 * typing. So `start`/`stop` pairs broadcast at most twice per window.
 */
const START_SCRIPT = `
if redis.call('SET', KEYS[1], '1', 'PX', ARGV[1], 'NX') then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[2])
  return 1
end
return 0`;

@Injectable()
export class TypingService {
  constructor(
    private readonly access: ConversationAccessService,
    private readonly blocks: BlocksService,
    private readonly redis: RedisService,
    private readonly emitter: RealtimeEmitter,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(TypingService.name);
  }

  async start(userId: string, conversationId: string): Promise<void> {
    const recipients = await this.recipients(userId, conversationId);
    if (!(await this.markTyping(conversationId, userId))) return;
    this.emitter.toUsers(recipients, ServerEvent.TYPING, { conversationId, userId, typing: true });
  }

  async stop(userId: string, conversationId: string): Promise<void> {
    const recipients = await this.recipients(userId, conversationId);
    if (!(await this.clearTyping(conversationId, userId))) return;
    this.emitter.toUsers(recipients, ServerEvent.TYPING, { conversationId, userId, typing: false });
  }

  /** Other members, minus anyone with a block relation to the typist. */
  private async recipients(userId: string, conversationId: string): Promise<string[]> {
    const membership = await this.access.requireMember(conversationId, userId);
    if (membership.type === 'DIRECT' && membership.peerId !== null) {
      await this.blocks.assertNotBlocked(userId, membership.peerId);
    }
    const others = (await this.access.memberIds(conversationId)).filter((id) => id !== userId);
    const blocked = await this.blocks.relatedBlocks(userId, others);
    return others.filter((id) => !blocked.has(id));
  }

  /** True for the first event of a window. Without Redis, nothing is throttled. */
  private async markTyping(conversationId: string, userId: string): Promise<boolean> {
    if (!this.redis.isReady()) return true;
    try {
      const first = await this.redis.client.eval(
        START_SCRIPT,
        2,
        throttleKey(conversationId, userId),
        activeKey(conversationId, userId),
        String(TYPING_THROTTLE_MS),
        String(TYPING_ACTIVE_MS),
      );
      return first === 1;
    } catch (error: unknown) {
      this.logger.warn({ err: error }, 'Typing throttle unavailable');
      return true;
    }
  }

  /**
   * True if a "typing" was broadcast and not yet followed by a stop. The throttle key stays, so
   * a quick start after a stop waits for the window like any other start. Without Redis, every
   * stop is broadcast (the per-socket and per-user event limits still apply).
   */
  private async clearTyping(conversationId: string, userId: string): Promise<boolean> {
    if (!this.redis.isReady()) return true;
    try {
      return (await this.redis.client.del(activeKey(conversationId, userId))) === 1;
    } catch (error: unknown) {
      this.logger.warn({ err: error }, 'Typing state unavailable');
      return true;
    }
  }
}
