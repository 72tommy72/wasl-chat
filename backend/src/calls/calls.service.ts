import { HttpStatus, Injectable } from '@nestjs/common';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import { ConversationAccessService } from '../conversations/conversation-access.service';
import { PostingPolicy } from '../conversations/posting-policy.service';
import { PresenceService } from '../realtime/presence.service';
import { RealtimeEmitter } from '../realtime/realtime.emitter';
import { ServerEvent } from '../realtime/realtime.types';
import type { WsCallInviteDto, WsCallRespondDto, WsCallSignalDto } from './calls.dto';

/**
 * One-to-one voice and video calls. The server only introduces the two people: it checks that
 * they share a direct conversation that is allowed (no block, account active) and relays the
 * WebRTC negotiation (`call.signal`) and call state changes (`call.state`) between them. Audio
 * and video flow directly between the browsers (peer to peer); no call state is stored.
 *
 * Every event is checked again against the conversation, so a user can only ever signal the
 * other participant of a direct conversation they belong to.
 */
@Injectable()
export class CallsService {
  constructor(
    private readonly access: ConversationAccessService,
    private readonly posting: PostingPolicy,
    private readonly emitter: RealtimeEmitter,
    private readonly presence: PresenceService,
  ) {}

  /** Rings the other person. `delivered` is false when they have no connected device. */
  async invite(userId: string, dto: WsCallInviteDto): Promise<{ delivered: boolean }> {
    const peerId = await this.peerOf(userId, dto.conversationId, true);
    const [status] = await this.presence.statuses([peerId]);
    const delivered = status?.online === true;
    if (delivered) {
      this.emitter.toUsers([peerId], ServerEvent.CALL_INCOMING, {
        callId: dto.callId,
        conversationId: dto.conversationId,
        from: userId,
        video: dto.video,
      });
    }
    return { delivered };
  }

  async signal(userId: string, dto: WsCallSignalDto): Promise<Record<string, never>> {
    if (dto.description === undefined && dto.candidate === undefined) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.VALIDATION_FAILED,
        'A signal needs a description or a candidate',
      );
    }
    const peerId = await this.peerOf(userId, dto.conversationId, false);
    this.emitter.toUsers([peerId], ServerEvent.CALL_SIGNAL, {
      callId: dto.callId,
      conversationId: dto.conversationId,
      from: userId,
      ...(dto.description === undefined ? {} : { description: dto.description }),
      ...(dto.candidate === undefined ? {} : { candidate: dto.candidate }),
    });
    return {};
  }

  /**
   * Answer, refusal, cancel, hang-up or "busy". The other person is told. When the call is
   * answered or refused on one device, the user's other devices stop ringing
   * (`answered-elsewhere`, `declined-elsewhere`).
   */
  async respond(
    userId: string,
    dto: WsCallRespondDto,
    sessionId: string,
  ): Promise<Record<string, never>> {
    const peerId = await this.peerOf(userId, dto.conversationId, false);
    const state = {
      callId: dto.callId,
      conversationId: dto.conversationId,
      from: userId,
      action: dto.action,
    };
    this.emitter.toUsers([peerId], ServerEvent.CALL_STATE, state);
    if (dto.action === 'accept' || dto.action === 'decline') {
      // My other devices were ringing too: they stop.
      this.emitter.toUserExceptSession(userId, sessionId, ServerEvent.CALL_STATE, {
        ...state,
        action: dto.action === 'accept' ? 'answered-elsewhere' : 'declined-elsewhere',
      });
    }
    return {};
  }

  /**
   * The other participant of a direct conversation the user belongs to. Starting a call also
   * requires that messaging them is allowed (blocks, deleted accounts).
   */
  private async peerOf(userId: string, conversationId: string, starting: boolean): Promise<string> {
    const membership = await this.access.requireMember(conversationId, userId);
    if (membership.type !== 'DIRECT' || membership.peerId === null) {
      throw new AppException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.VALIDATION_FAILED,
        'Calls are available in direct conversations',
      );
    }
    if (starting) await this.posting.assertCanPost(userId, membership);
    return membership.peerId;
  }
}
