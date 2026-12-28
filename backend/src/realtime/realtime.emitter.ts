import {
  Injectable,
  Optional,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Emitter } from '@socket.io/redis-emitter';
import { Redis } from 'ioredis';

import type { EnvironmentVariables } from '../config/env.validation';
import { MetricsService } from '../observability/metrics.service';
import { ServerEvent, sessionRoom, userRoom, type AppServer } from './realtime.types';

/** Pub/sub channel prefix shared by the Socket.IO adapter (API) and the emitter (workers). */
export function socketIoChannelPrefix(config: ConfigService<EnvironmentVariables, true>): string {
  // Channels are not scoped by Redis database number: keep environments apart.
  return `chat:${config.get('NODE_ENV', { infer: true })}:socket.io`;
}

interface Broadcaster {
  emit(event: string, payload: object): unknown;
  disconnectSockets(close: boolean): unknown;
  socketsLeave(room: string): unknown;
}

interface Target {
  to(rooms: string | string[]): Broadcaster & { except(rooms: string): Broadcaster };
  in(rooms: string | string[]): Broadcaster;
}

/**
 * Pushes events to connected users. Targets are user rooms, so a user with several devices gets
 * the event on each of them; with the Redis adapter, rooms span every API instance.
 *
 * In the API process the gateway attaches its Socket.IO server. A dedicated worker process has
 * no server: there, events go out through `@socket.io/redis-emitter`, which publishes to the
 * same Redis channels the API instances' adapters listen on.
 *
 * Delivery over a socket is best effort (at most once): a device that was offline or missed an
 * event catches up through the REST API with the last `seq` it has.
 */
@Injectable()
export class RealtimeEmitter implements OnApplicationBootstrap, OnApplicationShutdown {
  private server: AppServer | null = null;
  private emitter: Emitter | null = null;
  private emitterClient: Redis | null = null;

  constructor(
    private readonly config: ConfigService<EnvironmentVariables, true>,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  attach(server: AppServer): void {
    this.server = server;
  }

  /**
   * The gateway attaches its server while the application initialises, before this hook. No
   * server by now means a worker process: connect the Redis emitter right away, so the first
   * event a job raises does not hit a connection that is still being established.
   */
  onApplicationBootstrap(): void {
    if (this.server === null) this.target();
  }

  toUsers(userIds: readonly string[], event: string, payload: object): void {
    if (userIds.length === 0) return;
    this.target()?.to(userIds.map(userRoom)).emit(event, payload);
    this.metrics?.realtimePushes.inc({ event }, userIds.length);
  }

  /** To all devices of a user except one session (the device that caused the event). */
  toUserExceptSession(
    userId: string,
    sessionId: string | null,
    event: string,
    payload: object,
  ): void {
    const target = this.target()?.to(userRoom(userId));
    if (target === undefined) return;
    (sessionId === null ? target : target.except(sessionRoom(sessionId))).emit(event, payload);
  }

  toRoom(room: string, event: string, payload: object): void {
    this.target()?.to(room).emit(event, payload);
  }

  /** Removes every socket of a user from a room (e.g. presence after a block). */
  removeUserFromRoom(userId: string, room: string): void {
    this.target()?.in(userRoom(userId)).socketsLeave(room);
  }

  /** Tells the devices of ended sessions why, then disconnects them. */
  endSessions(sessionIds: readonly string[], reason: string): void {
    if (sessionIds.length === 0) return;
    const target = this.target();
    if (target === undefined) return;
    const rooms = sessionIds.map(sessionRoom);
    target.to(rooms).emit(ServerEvent.SESSION_REVOKED, { reason });
    target.in(rooms).disconnectSockets(true);
  }

  async onApplicationShutdown(): Promise<void> {
    const client = this.emitterClient;
    if (client === null) return;
    if (client.status === 'ready') await client.quit().catch(() => undefined);
    else client.disconnect();
  }

  private target(): Target | undefined {
    if (this.server !== null) return this.server;
    if (!this.config.get('SOCKET_IO_REDIS_ADAPTER', { infer: true })) return undefined;
    if (this.emitter === null) {
      const client = new Redis(this.config.get('REDIS_URL', { infer: true }), {
        connectionName: 'chat-backend:socket.io-emitter',
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        disconnectTimeout: 500,
      });
      client.on('error', () => undefined);
      // As with the adapter's publisher: a failed publish must never become an unhandled rejection.
      const publish = client.publish.bind(client);
      Object.assign(client, {
        publish: (channel: string | Buffer, message: string | Buffer): Promise<number> =>
          publish(channel, message).catch(() => 0),
      });
      this.emitterClient = client;
      this.emitter = new Emitter(client, { key: socketIoChannelPrefix(this.config) });
    }
    return this.emitter;
  }
}
