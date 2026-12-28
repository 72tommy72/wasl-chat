import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import request from 'supertest';

import {
  createHttpLogger,
  createRootLogger,
  isHealthCheckUrl,
  requestProps,
  serializeRequest,
  type HttpLoggerOptions,
} from './http-logger';

interface LogLine {
  level: string;
  msg: string;
  service: string;
  req?: Record<string, unknown>;
  res?: { statusCode: number };
  responseTime?: number;
  [key: string]: unknown;
}

function captureStream() {
  const lines: LogLine[] = [];
  return {
    lines,
    stream: {
      write(chunk: string) {
        lines.push(JSON.parse(chunk) as LogLine);
      },
    },
  };
}

/** Minimal HTTP server running only the logging middleware and a handler. */
function serverWith(
  options: Omit<HttpLoggerOptions, 'destination'>,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const { lines, stream } = captureStream();
  const httpLogger = createHttpLogger({ ...options, destination: stream });
  const server: Server = createServer((req, res) => {
    httpLogger(req, res, () => {
      handler(req, res);
    });
  });
  return { server, lines };
}

async function waitForLines(lines: LogLine[], count: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && lines.length < count; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const respond =
  (status: number) =>
  (_req: IncomingMessage, res: ServerResponse): void => {
    res.statusCode = status;
    res.end('ok');
  };

describe('createHttpLogger', () => {
  it('logs one structured line per request with the request id from the response header', async () => {
    const { server, lines } = serverWith({ level: 'info', format: 'json' }, respond(200));

    const res = await request(server)
      .get('/api/v1/conversations?cursor=abc&token=super-secret')
      .set('Authorization', 'Bearer eyJhbGciOi.secret-token')
      .set('Cookie', 'refresh=secret-cookie');
    await waitForLines(lines, 1);

    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatchObject({
      level: 'info',
      service: 'chat-backend',
      msg: 'request completed',
      req: { id: res.headers['x-request-id'], method: 'GET', url: '/api/v1/conversations' },
      res: { statusCode: 200 },
    });
    expect(typeof line?.responseTime).toBe('number');

    const serialized = JSON.stringify(lines);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('secret-cookie');
  });

  it.each([
    [404, 'warn'],
    [422, 'warn'],
    [500, 'error'],
    [503, 'error'],
  ])('logs status %i at level %s', async (status, level) => {
    const { server, lines } = serverWith({ level: 'info', format: 'json' }, respond(status));

    await request(server).get('/api/v1/anything');
    await waitForLines(lines, 1);

    expect(lines[0]).toMatchObject({ level, res: { statusCode: status } });
  });

  it('does not log health probes', async () => {
    const { server, lines } = serverWith({ level: 'info', format: 'json' }, respond(200));

    await request(server).get('/health');
    await request(server).get('/health/ready?probe=k8s');
    await request(server).get('/api/v1/after');
    await waitForLines(lines, 1);

    expect(lines.map((line) => line.req?.url)).toEqual(['/api/v1/after']);
  });

  it('writes nothing when the level is silent', async () => {
    const { server, lines } = serverWith({ level: 'silent', format: 'json' }, respond(500));

    await request(server).get('/api/v1/anything');

    expect(lines).toHaveLength(0);
  });
});

describe('createRootLogger', () => {
  it('redacts sensitive keys at the top level and one level deep', () => {
    const { lines, stream } = captureStream();
    const logger = createRootLogger({ level: 'info', format: 'json', destination: stream });

    logger.info(
      { password: 'p1', user: { refreshToken: 'r1', name: 'Mohamed' }, accessToken: 'a1' },
      'login',
    );

    expect(lines[0]).toMatchObject({
      password: '[REDACTED]',
      accessToken: '[REDACTED]',
      user: { refreshToken: '[REDACTED]', name: 'Mohamed' },
    });
  });

  it('refuses a custom destination together with pretty output', () => {
    const { stream } = captureStream();
    expect(() =>
      createRootLogger({ level: 'info', format: 'pretty', destination: stream }),
    ).toThrow(/cannot be combined/);
  });
});

describe('serializeRequest', () => {
  it('keeps only id, method and the path without query string', () => {
    expect(
      serializeRequest({ id: 'r1', method: 'GET', url: '/api/v1/conversations/42?x=1' }),
    ).toEqual({ id: 'r1', method: 'GET', url: '/api/v1/conversations/42' });
  });
});

describe('requestProps', () => {
  it('returns the matched route pattern and the authenticated user id', () => {
    const req = {
      route: { path: '/api/v1/conversations/:id' },
      user: { id: 'u1', sessionId: 's1' },
    } as unknown as IncomingMessage;
    expect(requestProps(req)).toEqual({ route: '/api/v1/conversations/:id', userId: 'u1' });
  });

  it('returns nothing before routing or for anonymous requests', () => {
    expect(requestProps({} as IncomingMessage)).toEqual({});
    expect(requestProps({ route: null, user: null } as unknown as IncomingMessage)).toEqual({});
  });
});

describe('isHealthCheckUrl', () => {
  it.each([
    ['/health', true],
    ['/health/db', true],
    ['/health?x=1', true],
    ['/healthz', false],
    ['/api/v1/health', false],
    [undefined, false],
  ])('%j → %s', (url, expected) => {
    expect(isHealthCheckUrl(url)).toBe(expected);
  });
});
