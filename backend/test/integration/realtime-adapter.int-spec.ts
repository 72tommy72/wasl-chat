import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { io } from 'socket.io-client';

import { RealtimeIoAdapter } from '../../src/realtime/realtime-io.adapter';

const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:1';

/** The adapter is built like in app.setup.ts, on a bare HTTP server. */
function startServer(redisUrl: string, onRedisError: (error: Error) => void) {
  const http: HttpServer = createServer();
  const adapter = new RealtimeIoAdapter(http as never, {
    allowedOrigins: [],
    redis: { url: redisUrl, channelPrefix: `adapter-spec:${String(Date.now())}` },
    onRedisError,
  });
  const server = adapter.createIOServer(0);
  return { http, adapter, server };
}

describe('RealtimeIoAdapter with Redis unavailable', () => {
  it('keeps delivering locally, reports the outage once and never leaks a rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const errors: Error[] = [];
    const { http, adapter, server } = startServer(UNREACHABLE_REDIS_URL, (error) => {
      errors.push(error);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    server.on('connection', (socket) => {
      void socket.join('room');
    });

    const { port } = http.address() as AddressInfo;
    const client = io(`http://127.0.0.1:${String(port)}`, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => {
          resolve();
        });
        client.once('connect_error', reject);
      });
      const received = new Promise<unknown>((resolve) => client.once('ping-room', resolve));
      // Broadcasting publishes to Redis (which fails) and delivers to local sockets.
      server.to('room').emit('ping-room', { n: 1 });
      expect(await received).toEqual({ n: 1 });
      server.in('room').disconnectSockets(false);
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(errors.length).toBeLessThanOrEqual(2); // once per client (publisher, subscriber)
      expect(unhandled).toEqual([]);
    } finally {
      client.disconnect();
      process.off('unhandledRejection', onUnhandled);
      await adapter.close(server);
      await new Promise((resolve) => http.close(resolve));
    }
  });
});
