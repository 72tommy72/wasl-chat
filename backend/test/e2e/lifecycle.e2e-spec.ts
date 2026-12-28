import type { NestExpressApplication } from '@nestjs/platform-express';

import { PrismaService } from '../../src/infrastructure/prisma/prisma.service';
import { RedisService } from '../../src/infrastructure/redis/redis.service';
import { createUser } from '../utils/auth';
import { connectSocket, disconnected } from '../utils/socket';
import { createTestApp } from '../utils/test-app';

/**
 * Graceful shutdown: connections to PostgreSQL and Redis close only after the HTTP server and
 * the WebSocket gateway have stopped, so requests in flight and socket disconnect handlers never
 * find them closed (which used to end the process with an unhandled rejection under load).
 */
describe('Application lifecycle (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  it('closes the database and Redis last, after the server and every socket', async () => {
    const users = await Promise.all([createUser(app), createUser(app), createUser(app)]);
    const sockets = await Promise.all(users.map((user) => connectSocket(app, user.accessToken)));
    const closed = sockets.map((socket) => disconnected(socket));

    const server = app.getHttpServer();
    const prisma = app.get(PrismaService);
    const redis = app.get(RedisService);
    // Which of the two closes first does not matter (neither uses the other); what matters is
    // that both close once, after the HTTP server has stopped listening.
    const listeningWhenClosed: Record<string, boolean> = {};
    const realDisconnect = prisma.$disconnect.bind(prisma);
    jest.spyOn(prisma, '$disconnect').mockImplementation(() => {
      listeningWhenClosed.database = server.listening;
      return realDisconnect();
    });
    const realQuit = redis.client.quit.bind(redis.client);
    jest.spyOn(redis.client, 'quit').mockImplementation(() => {
      listeningWhenClosed.redis = server.listening;
      return realQuit();
    });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);

    try {
      await app.close();
      expect(await Promise.all(closed)).toHaveLength(3);
      expect(listeningWhenClosed).toEqual({ database: false, redis: false });
      expect(prisma.$disconnect).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
