import { randomUUID } from 'node:crypto';

import { Controller, Get } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { Public } from '../../src/auth/decorators/auth.decorators';
import { validateEnv, type EnvironmentVariables } from '../../src/config/env.validation';
import { bearer, createUser } from '../utils/auth';
import { closeAllSockets, connectSocket, emitAck } from '../utils/socket';
import { createTestApp } from '../utils/test-app';

const METRICS_TOKEN = 'metrics-token-for-the-e2e-suite-0123456789';

@Controller('__boom')
class BoomController {
  @Public()
  @Get()
  explode(): never {
    throw new Error('database exploded (test)');
  }
}

/** Value of one series in the Prometheus text format, or undefined if absent. */
function valueOf(
  text: string,
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  for (const line of text.split('\n')) {
    if (line.startsWith('#') || !line.startsWith(name)) continue;
    const match = /^([a-z_:]+)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (match?.[1] !== name) continue;
    const present = new Map<string, string>();
    for (const pair of (match[2] ?? '').matchAll(/(\w+)="([^"]*)"/g)) {
      present.set(pair[1] ?? '', pair[2] ?? '');
    }
    if (Object.entries(labels).every(([key, value]) => present.get(key) === value)) {
      return Number(match[3]);
    }
  }
  return undefined;
}

describe('Metrics (e2e)', () => {
  let app: NestExpressApplication;
  const http = () => request(app.getHttpServer());
  const scrape = async () =>
    (await http().get('/metrics').set('Authorization', `Bearer ${METRICS_TOKEN}`).expect(200)).text;

  beforeAll(async () => {
    const env = validateEnv({ ...process.env, METRICS_TOKEN });
    const config = {
      get: (key: keyof EnvironmentVariables) => env[key],
    } as unknown as ConfigService<EnvironmentVariables, true>;
    app = await createTestApp({
      controllers: [BoomController],
      override: (builder) => builder.overrideProvider(ConfigService).useValue(config),
    });
  });

  afterEach(() => {
    closeAllSockets();
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires the metrics token (not a user token)', async () => {
    await http().get('/metrics').expect(401);
    await http().get('/metrics').set('Authorization', 'Bearer wrong-token-wrong-token').expect(401);
    const user = await createUser(app);
    await http().get('/metrics').set(bearer(user)).expect(401);
    const res = await http()
      .get('/metrics')
      .set('Authorization', `Bearer ${METRICS_TOKEN}`)
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('exposes process, database, Redis and queue state', async () => {
    const text = await scrape();
    expect(valueOf(text, 'process_cpu_user_seconds_total')).toBeGreaterThan(0);
    expect(text).toContain('nodejs_eventloop_lag_seconds');
    expect(valueOf(text, 'chat_db_pool_connections', { state: 'max' })).toBe(10);
    expect(valueOf(text, 'chat_db_pool_connections', { state: 'total' })).toBeGreaterThan(0);
    expect(valueOf(text, 'chat_redis_up')).toBe(1);
    expect(valueOf(text, 'chat_queue_jobs', { queue: 'email', state: 'waiting' })).toBeDefined();
  });

  it('labels HTTP requests by route pattern, never by raw URL', async () => {
    const user = await createUser(app);
    const id = randomUUID();
    await http().get(`/api/v1/conversations/${id}`).set(bearer(user)).expect(404);
    await http().get(`/api/v1/no-such-route/${randomUUID()}`).expect(404);

    const text = await scrape();
    expect(text).not.toContain(id);
    expect(
      valueOf(text, 'chat_http_requests_total', {
        method: 'GET',
        route: '/api/v1/conversations/:conversationId',
        status: '404',
      }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      valueOf(text, 'chat_http_requests_total', { route: 'unmatched', status: '404' }),
    ).toBeGreaterThanOrEqual(1);
    expect(text).toContain('chat_http_request_duration_seconds_bucket');
  });

  it('counts sign-ins by outcome, messages, and unexpected errors by source', async () => {
    const user = await createUser(app);
    await http()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'not-the-password-123' })
      .expect(401);
    const other = await createUser(app);
    const dm = (
      (
        await http()
          .post('/api/v1/conversations')
          .set(bearer(user))
          .send({ type: 'DIRECT', userId: other.id })
          .expect(201)
      ).body as { id: string }
    ).id;
    const before = valueOf(await scrape(), 'chat_messages_created_total') ?? 0;
    await http()
      .post(`/api/v1/conversations/${dm}/messages`)
      .set(bearer(user))
      .send({ clientMessageId: randomUUID(), content: 'counted' })
      .expect(201);
    await http().get('/api/v1/__boom').expect(500);
    await new Promise((resolve) => setTimeout(resolve, 50)); // events are delivered async

    const text = await scrape();
    expect(valueOf(text, 'chat_auth_logins_total', { outcome: 'success' })).toBeGreaterThan(0);
    expect(
      valueOf(text, 'chat_auth_logins_total', { outcome: 'invalid_credentials' }),
    ).toBeGreaterThanOrEqual(1);
    expect(valueOf(text, 'chat_messages_created_total')).toBe(before + 1);
    expect(valueOf(text, 'chat_errors_total', { source: 'http' })).toBeGreaterThanOrEqual(1);
  });

  it('tracks open sockets and client events', async () => {
    const user = await createUser(app);
    const before = valueOf(await scrape(), 'chat_ws_connections') ?? 0;
    const socket = await connectSocket(app, user.accessToken);
    expect(valueOf(await scrape(), 'chat_ws_connections')).toBe(before + 1);

    await emitAck(socket, 'typing.start', { conversationId: randomUUID() });
    const text = await scrape();
    expect(
      valueOf(text, 'chat_ws_events_total', { event: 'typing.start', outcome: 'rejected' }),
    ).toBeGreaterThanOrEqual(1);
    expect(text).toContain(
      'chat_ws_event_duration_seconds_bucket{le="0.005",event="typing.start"}',
    );

    socket.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(valueOf(await scrape(), 'chat_ws_connections')).toBe(before);
  });
});
