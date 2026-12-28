import type { IncomingMessage } from 'node:http';

import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';

import { JSON_BODY_LIMIT_BYTES } from '../common/http/json-body';

export const SOCKET_PATH = '/socket.io';

export interface RealtimeAdapterOptions {
  /** Browser origins allowed to connect (the HTTP CORS allowlist). */
  allowedOrigins: readonly string[];
  /** Broadcast through Redis pub/sub (multi-instance). Unset: in-memory, single instance. */
  redis?: { url: string; channelPrefix: string } | undefined;
  /** Where connection problems of the pub/sub clients are reported. */
  onRedisError?: (error: Error) => void;
}

/**
 * Socket.IO server settings, in one place:
 *
 * - messages are limited to the size of an HTTP JSON body (a chat message is small);
 * - heartbeats detect dead connections within ~45 s (25 s ping interval + 20 s timeout);
 * - browser origins are checked against the CORS allowlist for every transport. Plain WebSocket
 *   upgrades are not covered by CORS, so this is enforced in `allowRequest`. Authentication
 *   uses an explicit token rather than cookies, so cross-site WebSocket hijacking would gain
 *   nothing anyway; the check is defence in depth. Non-browser clients send no Origin header;
 * - with Redis, room broadcasts (`to(room).emit`, `disconnectSockets`, `socketsLeave`) reach
 *   the sockets of every instance.
 */
export class RealtimeIoAdapter extends IoAdapter {
  private readonly clients: Redis[] = [];

  constructor(
    app: INestApplicationContext,
    private readonly options: RealtimeAdapterOptions,
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const allowed = new Set(this.options.allowedOrigins);
    // Nest types the parameter as a complete ServerOptions; socket.io itself takes a partial one.
    const server = super.createIOServer(port, {
      ...options,
      path: SOCKET_PATH,
      serveClient: false,
      maxHttpBufferSize: JSON_BODY_LIMIT_BYTES,
      pingInterval: 25_000,
      pingTimeout: 20_000,
      connectTimeout: 10_000,
      cors: { origin: [...allowed], credentials: false },
      allowRequest: (request: IncomingMessage, callback) => {
        const origin = request.headers.origin;
        callback(null, origin === undefined || allowed.has(origin));
      },
    } as ServerOptions);

    if (this.options.redis !== undefined) {
      const { pub, sub } = this.createPubSub(this.options.redis.url);
      server.adapter(createAdapter(pub, sub, { key: this.options.redis.channelPrefix }));
    }
    return server;
  }

  override async close(server: Server): Promise<void> {
    await super.close(server);
    // quit() waits for pending commands; with Redis down they never complete, so a client that
    // is not connected is closed at once (shutdown must not hang on a soft dependency).
    await Promise.all(
      this.clients.map(async (client) => {
        if (client.status === 'ready') await client.quit().catch(() => undefined);
        else client.disconnect();
      }),
    );
    this.clients.length = 0;
  }

  /**
   * Failure policy (Redis is a soft dependency):
   * - the publisher fails fast while disconnected (no offline queue). The adapter does not handle
   *   publish errors, so they are caught here: local sockets still get every event, other
   *   instances miss it, and their clients catch up over REST;
   * - the subscriber waits for Redis and re-subscribes on reconnect.
   */
  private createPubSub(url: string): { pub: Redis; sub: Redis } {
    let reported = false;
    const report = (error: Error): void => {
      if (reported) return;
      reported = true;
      this.options.onRedisError?.(error);
    };
    const common = {
      connectionName: 'chat-backend:socket.io',
      // Like RedisService: do not keep the process alive for 2 s on shutdown during an outage.
      disconnectTimeout: 500,
      retryStrategy: (attempt: number) => Math.min(attempt * 200, 5_000),
    };
    const pub = new Redis(url, { ...common, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    const sub = new Redis(url, { ...common, maxRetriesPerRequest: null });
    for (const client of [pub, sub]) {
      client.on('error', report);
      client.on('ready', () => {
        reported = false;
      });
    }
    const publish = pub.publish.bind(pub);
    const safePublish = (channel: string | Buffer, message: string | Buffer): Promise<number> =>
      publish(channel, message).catch((error: unknown) => {
        report(error instanceof Error ? error : new Error(String(error)));
        return 0;
      });
    Object.assign(pub, { publish: safePublish });
    this.clients.push(pub, sub);
    return { pub, sub };
  }
}
