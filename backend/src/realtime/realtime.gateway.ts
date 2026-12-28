import { HttpStatus, Inject } from '@nestjs/common';
import {
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
} from '@nestjs/websockets';
import { PinoLogger } from 'nestjs-pino';

import type { AuthUser } from '../auth/auth.types';
import { SessionService } from '../auth/session.service';
import {
  AppException,
  ErrorCode,
  RequestValidationException,
} from '../common/errors/app.exception';
import {
  hashSubject,
  RATE_LIMIT_OPTIONS,
  type RateLimitOptions,
} from '../common/rate-limit/rate-limit.guard';
import { RateLimiterService, type RateLimitRule } from '../common/rate-limit/rate-limiter.service';
import { createValidationPipe } from '../common/validation/validation.pipe';
import { ErrorReporter } from '../observability/error-reporter';
import { MetricsService } from '../observability/metrics.service';
import type { MessageDto } from '../messages/dto/message.dto';
import {
  MESSAGE_CHANGE_LIMITS,
  MESSAGE_SEND_LIMITS,
  RECEIPT_LIMITS,
} from '../messages/message.limits';
import { MessagesService } from '../messages/messages.service';
import { CallsService } from '../calls/calls.service';
import { WsCallInviteDto, WsCallRespondDto, WsCallSignalDto } from '../calls/calls.dto';
import type { ReadStateDto } from '../receipts/dto/receipt.dto';
import { ReceiptsService } from '../receipts/receipts.service';
import { ContactsService } from '../users/contacts.service';
import {
  WsConversationRefDto,
  WsEditMessageDto,
  WsMarkPositionDto,
  WsMessageRefDto,
  WsPresenceDto,
  WsSendMessageDto,
} from './dto/realtime.dto';
import { presenceMember } from './presence.keys';
import { PresenceService, type PresenceStatus } from './presence.service';
import { connectError, isExpectedError, toAckError } from './realtime-errors';
import { RealtimeEmitter } from './realtime.emitter';
import {
  ClientEvent,
  presenceRoom,
  ServerEvent,
  sessionRoom,
  userRoom,
  type Ack,
  type AppServer,
  type AppSocket,
} from './realtime.types';
import { SocketAuthService } from './socket-auth.service';
import { TypingService } from './typing.service';

/**
 * Per-socket ceiling on client events of any kind, against floods from a single connection.
 * Checked in memory, before anything else, so a flood costs no Redis or database work.
 */
const SOCKET_EVENT_LIMIT = { limit: 120, windowMs: 10_000 };
/**
 * Per-user ceiling on client events across all sockets and instances (many sockets would
 * otherwise multiply the per-socket ceiling).
 */
const USER_EVENT_LIMIT: RateLimitRule = { name: 'ws:events:user', limit: 300, windowSeconds: 10 };
/** Calls a user can start per minute (ringing is a way to pester someone). */
const CALL_INVITE_LIMITS: readonly RateLimitRule[] = [
  { name: 'ws:call-invite:user', limit: 10, windowSeconds: 60 },
];
/** New connections per user (reconnect storms, scripted abuse). */
const CONNECT_LIMIT: RateLimitRule = { name: 'ws:connect:user', limit: 30, windowSeconds: 60 };
/**
 * Concurrent sockets per user across instances (20 devices, a few tabs each). Soft under
 * concurrent connects, bounded by CONNECT_LIMIT.
 */
export const MAX_SOCKETS_PER_USER = 30;

/**
 * WebSocket entry point (Socket.IO). Handlers only translate: they authenticate, validate and
 * call the same services as the REST API, then acknowledge with `{ ok, data }` or
 * `{ ok: false, error: { code, message, details? } }` — the HTTP error codes, unchanged.
 */
@WebSocketGateway()
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private readonly server!: AppServer;

  private readonly validation = createValidationPipe();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly eventCounters = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly auth: SocketAuthService,
    private readonly messages: MessagesService,
    private readonly emitter: RealtimeEmitter,
    private readonly presence: PresenceService,
    private readonly contacts: ContactsService,
    private readonly typing: TypingService,
    private readonly receipts: ReceiptsService,
    private readonly calls: CallsService,
    private readonly sessions: SessionService,
    private readonly limiter: RateLimiterService,
    @Inject(RATE_LIMIT_OPTIONS) private readonly rateLimit: RateLimitOptions,
    private readonly logger: PinoLogger,
    private readonly metrics: MetricsService,
    private readonly reporter: ErrorReporter,
  ) {
    this.logger.setContext(RealtimeGateway.name);
  }

  afterInit(server: AppServer): void {
    this.emitter.attach(server);
    // Runs before "connection": an unauthenticated socket never reaches a handler or a room.
    server.use((socket, next) => {
      this.authenticate(socket).then(
        () => {
          next();
        },
        (error: unknown) => {
          next(connectError(error));
        },
      );
    });
  }

  /**
   * Socket.IO does not await these handlers: an exception here would be an unhandled rejection
   * (which ends the process). Failures are logged instead; a socket that could not be
   * registered is closed so the client reconnects.
   */
  async handleConnection(socket: AppSocket): Promise<void> {
    try {
      await this.registerConnection(socket);
    } catch (error: unknown) {
      this.logger.error(
        { err: error, socketId: socket.id, userId: socket.data.user.id },
        'Socket connection setup failed',
      );
      socket.disconnect(true);
    }
  }

  private async registerConnection(socket: AppSocket): Promise<void> {
    const { user, token } = socket.data;
    await socket.join([userRoom(user.id), sessionRoom(user.sessionId)]);

    // An access token is short-lived; the socket lives only as long as the token that opened it.
    // Clients reconnect with a fresh token (refresh first) when they receive auth.expired.
    const timer = setTimeout(
      () => {
        socket.emit(ServerEvent.AUTH_EXPIRED, {});
        socket.disconnect(true);
      },
      Math.max(0, token.exp * 1000 - Date.now()),
    );
    timer.unref();
    this.expiryTimers.set(socket.id, timer);
    // Counted together with the timer: handleDisconnect decrements exactly the sockets it finds.
    this.metrics.wsConnections.inc();

    await this.presence.connected(user.id, presenceMember(user.sessionId, socket.id));
    void this.sessions.touch(user.sessionId).catch(() => undefined);
    // Disconnected while we were registering it: handleDisconnect may have run first.
    if (socket.disconnected)
      await this.presence.disconnected(user.id, presenceMember(user.sessionId, socket.id));

    this.logger.debug(
      {
        event: 'socket_connected',
        userId: user.id,
        sessionId: user.sessionId,
        socketId: socket.id,
      },
      'Socket connected',
    );
  }

  async handleDisconnect(socket: AppSocket): Promise<void> {
    // Sockets refused at the handshake never reached handleConnection, so they are not counted.
    if (this.expiryTimers.has(socket.id)) this.metrics.wsConnections.dec();
    clearTimeout(this.expiryTimers.get(socket.id));
    this.expiryTimers.delete(socket.id);
    this.eventCounters.delete(socket.id);
    // socket.data.user is unset when the handshake was rejected.
    const user = socket.data.user as AuthUser | undefined;
    if (user !== undefined) {
      try {
        await this.presence.disconnected(user.id, presenceMember(user.sessionId, socket.id));
      } catch (error: unknown) {
        // The entry expires on its own; the sweeper reports the user offline then.
        this.logger.warn(
          { err: error, socketId: socket.id, userId: user.id },
          'Could not record a disconnect',
        );
      }
    }
    this.logger.debug(
      { event: 'socket_disconnected', userId: user?.id, socketId: socket.id },
      'Socket disconnected',
    );
  }

  // ─── Client events ─────────────────────────────────────────────────────────────────────

  @SubscribeMessage(ClientEvent.MESSAGE_SEND)
  async onMessageSend(
    socket: AppSocket,
    payload: unknown,
  ): Promise<Ack<{ message: MessageDto; created: boolean }>> {
    return this.run(socket, ClientEvent.MESSAGE_SEND, async (user) => {
      const dto = await this.validate(WsSendMessageDto, payload);
      await this.consume(MESSAGE_SEND_LIMITS, user.id);
      return this.messages.send(user.id, dto.conversationId, dto);
    });
  }

  @SubscribeMessage(ClientEvent.MESSAGE_EDIT)
  async onMessageEdit(socket: AppSocket, payload: unknown): Promise<Ack<{ message: MessageDto }>> {
    return this.run(socket, ClientEvent.MESSAGE_EDIT, async (user) => {
      const dto = await this.validate(WsEditMessageDto, payload);
      await this.consume(MESSAGE_CHANGE_LIMITS, user.id);
      return {
        message: await this.messages.edit(user.id, dto.conversationId, dto.messageId, dto.content),
      };
    });
  }

  @SubscribeMessage(ClientEvent.MESSAGE_DELETE)
  async onMessageDelete(socket: AppSocket, payload: unknown): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.MESSAGE_DELETE, async (user) => {
      const dto = await this.validate(WsMessageRefDto, payload);
      await this.consume(MESSAGE_CHANGE_LIMITS, user.id);
      await this.messages.delete(user.id, dto.conversationId, dto.messageId);
      return {};
    });
  }

  /**
   * Subscribes to the online status of contacts. Users the caller may not see (no shared
   * conversation, or a block) are left out silently, so the answer reveals nothing about them.
   */
  @SubscribeMessage(ClientEvent.PRESENCE_SUBSCRIBE)
  async onPresenceSubscribe(
    socket: AppSocket,
    payload: unknown,
  ): Promise<Ack<{ statuses: PresenceStatus[] }>> {
    return this.run(socket, ClientEvent.PRESENCE_SUBSCRIBE, async (user) => {
      const dto = await this.validate(WsPresenceDto, payload);
      const visible = await this.contacts.visibleTo(user.id, dto.userIds);
      await socket.join(visible.map(presenceRoom));
      return { statuses: await this.presence.statuses(visible) };
    });
  }

  @SubscribeMessage(ClientEvent.PRESENCE_UNSUBSCRIBE)
  async onPresenceUnsubscribe(
    socket: AppSocket,
    payload: unknown,
  ): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.PRESENCE_UNSUBSCRIBE, async () => {
      const dto = await this.validate(WsPresenceDto, payload);
      for (const userId of dto.userIds) await socket.leave(presenceRoom(userId));
      return {};
    });
  }

  @SubscribeMessage(ClientEvent.TYPING_START)
  async onTypingStart(socket: AppSocket, payload: unknown): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.TYPING_START, async (user) => {
      const dto = await this.validate(WsConversationRefDto, payload);
      await this.typing.start(user.id, dto.conversationId);
      return {};
    });
  }

  @SubscribeMessage(ClientEvent.TYPING_STOP)
  async onTypingStop(socket: AppSocket, payload: unknown): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.TYPING_STOP, async (user) => {
      const dto = await this.validate(WsConversationRefDto, payload);
      await this.typing.stop(user.id, dto.conversationId);
      return {};
    });
  }

  @SubscribeMessage(ClientEvent.MARK_READ)
  async onMarkRead(socket: AppSocket, payload: unknown): Promise<Ack<ReadStateDto>> {
    return this.run(socket, ClientEvent.MARK_READ, async (user) => {
      const dto = await this.validate(WsMarkPositionDto, payload);
      await this.consume(RECEIPT_LIMITS, user.id);
      return this.receipts.markRead(user.id, dto.conversationId, dto.seq, user.sessionId);
    });
  }

  @SubscribeMessage(ClientEvent.MARK_DELIVERED)
  async onMarkDelivered(socket: AppSocket, payload: unknown): Promise<Ack<ReadStateDto>> {
    return this.run(socket, ClientEvent.MARK_DELIVERED, async (user) => {
      const dto = await this.validate(WsMarkPositionDto, payload);
      await this.consume(RECEIPT_LIMITS, user.id);
      return this.receipts.markDelivered(user.id, dto.conversationId, dto.seq);
    });
  }

  @SubscribeMessage(ClientEvent.CALL_INVITE)
  async onCallInvite(socket: AppSocket, payload: unknown): Promise<Ack<{ delivered: boolean }>> {
    return this.run(socket, ClientEvent.CALL_INVITE, async (user) => {
      const dto = await this.validate(WsCallInviteDto, payload);
      await this.consume(CALL_INVITE_LIMITS, user.id);
      return this.calls.invite(user.id, dto);
    });
  }

  @SubscribeMessage(ClientEvent.CALL_SIGNAL)
  async onCallSignal(socket: AppSocket, payload: unknown): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.CALL_SIGNAL, async (user) => {
      const dto = await this.validate(WsCallSignalDto, payload);
      return this.calls.signal(user.id, dto);
    });
  }

  @SubscribeMessage(ClientEvent.CALL_RESPOND)
  async onCallRespond(socket: AppSocket, payload: unknown): Promise<Ack<Record<string, never>>> {
    return this.run(socket, ClientEvent.CALL_RESPOND, async (user) => {
      const dto = await this.validate(WsCallRespondDto, payload);
      return this.calls.respond(user.id, dto, user.sessionId);
    });
  }

  // ─── Plumbing ──────────────────────────────────────────────────────────────────────────

  private async authenticate(socket: AppSocket): Promise<void> {
    const identity = await this.auth.authenticate(socket.handshake);
    await this.consume([CONNECT_LIMIT], identity.user.id);
    if (this.rateLimit.enabled) {
      const open = await this.presence.socketCount(identity.user.id);
      if (open !== undefined && open >= MAX_SOCKETS_PER_USER) {
        this.metrics.rateLimited.inc({ rule: 'ws:sockets:user' });
        throw new AppException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.TOO_MANY_REQUESTS,
          `At most ${String(MAX_SOCKETS_PER_USER)} connections per account; close another tab or device first`,
        );
      }
    }
    socket.data.user = identity.user;
    socket.data.token = identity.token;
  }

  /**
   * Every client event: flood check, session re-check (sessions can end while the socket is
   * open), the handler, and a uniform acknowledgement. Errors never escape to Socket.IO.
   */
  private async run<T>(
    socket: AppSocket,
    event: string,
    handler: (user: AuthUser) => Promise<T>,
  ): Promise<Ack<T>> {
    const stop = this.metrics.wsEventDuration.startTimer({ event });
    try {
      this.checkFlood(socket.id);
      let user: AuthUser;
      try {
        user = await this.auth.check(socket.data.token);
      } catch (error: unknown) {
        // The ack must go out before the connection closes.
        setImmediate(() => socket.disconnect(true));
        throw error;
      }
      await this.consume([USER_EVENT_LIMIT], user.id);
      const data = await handler(user);
      this.metrics.wsEvents.inc({ event, outcome: 'ok' });
      return { ok: true, data };
    } catch (error: unknown) {
      const expected = isExpectedError(error);
      this.metrics.wsEvents.inc({ event, outcome: expected ? 'rejected' : 'error' });
      if (!expected) {
        this.logger.error(
          { err: error, event, userId: socket.data.user.id, socketId: socket.id },
          'WebSocket handler failed',
        );
        this.reporter.report(error, { source: 'websocket', event, userId: socket.data.user.id });
      }
      return { ok: false, error: toAckError(error) };
    } finally {
      stop();
    }
  }

  private async validate<T extends object>(dto: new () => T, payload: unknown): Promise<T> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new RequestValidationException([
        { rule: 'isObject', message: 'Payload must be an object' },
      ]);
    }
    return (await this.validation.transform(payload, {
      type: 'body',
      metatype: dto,
      data: '',
    })) as T;
  }

  private async consume(rules: readonly RateLimitRule[], userId: string): Promise<void> {
    if (!this.rateLimit.enabled) return;
    const subject = hashSubject(userId);
    for (const rule of rules) {
      const decision = await this.limiter.consume(rule, subject);
      if (!decision.allowed) {
        this.metrics.rateLimited.inc({ rule: rule.name });
        throw tooManyRequests();
      }
    }
  }

  private checkFlood(socketId: string): void {
    if (!this.rateLimit.enabled) return;
    const now = Date.now();
    let counter = this.eventCounters.get(socketId);
    if (counter === undefined || counter.resetAt <= now) {
      counter = { count: 0, resetAt: now + SOCKET_EVENT_LIMIT.windowMs };
      this.eventCounters.set(socketId, counter);
    }
    counter.count += 1;
    if (counter.count > SOCKET_EVENT_LIMIT.limit) {
      this.metrics.rateLimited.inc({ rule: 'ws:events:socket' });
      throw tooManyRequests();
    }
  }
}

function tooManyRequests(): AppException {
  return new AppException(
    HttpStatus.TOO_MANY_REQUESTS,
    ErrorCode.TOO_MANY_REQUESTS,
    'Too many requests. Try again later.',
  );
}
