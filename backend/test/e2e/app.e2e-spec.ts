import { Body, Controller, Get, HttpStatus, Param, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IsInt, IsOptional, IsString, MinLength } from 'class-validator';
import request from 'supertest';

import { Public } from '../../src/auth/decorators/auth.decorators';
import { AppException } from '../../src/common/errors/app.exception';
import { createHttpLogger, HTTP_LOGGER } from '../../src/common/logging/http-logger';
import { createTestApp, LogCapture } from '../utils/test-app';

class EchoDto {
  @IsString()
  @MinLength(3)
  name!: string;

  @IsOptional()
  @IsInt()
  age?: number;
}

/** Test-only routes that exercise the global pipe, filter and logging through real HTTP. */
@Public()
@Controller('__probe')
class ProbeController {
  @Post('echo')
  echo(@Body() dto: EchoDto): EchoDto {
    return dto;
  }

  @Get('items/:id')
  item(@Param('id') id: string): { id: string } {
    return { id };
  }

  @Get('boom')
  boom(): never {
    throw new Error('connect ECONNREFUSED 10.0.0.5:5432 user=chat password=hunter2');
  }

  @Get('conflict')
  conflict(): never {
    throw new AppException(HttpStatus.CONFLICT, 'USERNAME_TAKEN', 'Username is already taken');
  }
}

interface ErrorBody {
  error: {
    statusCode: number;
    code: string;
    message: string;
    details?: { field?: string; rule?: string; message: string }[];
    requestId: string | null;
    timestamp: string;
    path: string;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('Application (e2e)', () => {
  let app: NestExpressApplication;
  const logs = new LogCapture();

  beforeAll(async () => {
    app = await createTestApp({
      controllers: [ProbeController],
      override: (builder) =>
        builder
          .overrideProvider(HTTP_LOGGER)
          .useValue(createHttpLogger({ level: 'info', format: 'json', destination: logs })),
    });
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  describe('health endpoints (outside the /api/v1 prefix)', () => {
    it('GET /health reports liveness', async () => {
      const res = await http().get('/health').expect(200);

      expect(res.body).toEqual({
        status: 'up',
        uptimeSeconds: expect.any(Number) as unknown,
        timestamp: expect.any(String) as unknown,
      });
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('GET /health/db checks PostgreSQL', async () => {
      const res = await http().get('/health/db').expect(200);
      expect(res.body).toEqual({ status: 'up', latencyMs: expect.any(Number) as unknown });
    });

    it('GET /health/redis checks Redis', async () => {
      const res = await http().get('/health/redis').expect(200);
      expect(res.body).toEqual({ status: 'up', latencyMs: expect.any(Number) as unknown });
    });

    it('GET /health/ready aggregates both', async () => {
      const res = await http().get('/health/ready').expect(200);
      expect(res.body).toMatchObject({
        status: 'up',
        checks: { database: { status: 'up' }, redis: { status: 'up' } },
      });
    });

    it('is not also served under the API prefix', async () => {
      await http().get('/api/v1/health').expect(404);
    });

    it('does not write request log lines for probes', async () => {
      await http().get('/health/ready').set('x-request-id', 'probe-not-logged').expect(200);
      await http().get('/api/v1/__probe/items/after-probe').expect(200);
      await logs.waitFor(
        (line) =>
          (line.req as { url?: string } | undefined)?.url === '/api/v1/__probe/items/after-probe',
      );

      expect(
        logs.lines.some(
          (line) => (line.req as { id?: string } | undefined)?.id === 'probe-not-logged',
        ),
      ).toBe(false);
    });
  });

  describe('request ids', () => {
    it('generates one and returns it in x-request-id', async () => {
      const res = await http().get('/health').expect(200);
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('propagates a safe upstream id', async () => {
      const res = await http().get('/health').set('x-request-id', 'gateway-7f3a').expect(200);
      expect(res.headers['x-request-id']).toBe('gateway-7f3a');
    });

    it('replaces an unsafe upstream id', async () => {
      const res = await http().get('/health').set('x-request-id', 'x'.repeat(500)).expect(200);
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('is exposed to browsers through CORS', async () => {
      const res = await http().get('/health').set('Origin', 'http://allowed.example');
      expect(res.headers['access-control-expose-headers']).toContain('x-request-id');
    });
  });

  describe('error responses', () => {
    it('unknown route → 404 ROUTE_NOT_FOUND without echoing the query string', async () => {
      const res = await http().get('/api/v1/does-not-exist?token=secret-reset-token').expect(404);
      const body = res.body as ErrorBody;

      expect(body.error).toEqual({
        statusCode: 404,
        code: 'ROUTE_NOT_FOUND',
        message: 'Cannot GET /api/v1/does-not-exist',
        requestId: res.headers['x-request-id'],
        timestamp: expect.any(String) as unknown,
        path: '/api/v1/does-not-exist',
      });
      expect(res.text).not.toContain('secret-reset-token');
    });

    it('malformed JSON → 400 MALFORMED_JSON without parser internals', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .set('Content-Type', 'application/json')
        .send('{"name": "abc",')
        .expect(400);
      const body = res.body as ErrorBody;

      expect(body.error).toMatchObject({
        code: 'MALFORMED_JSON',
        message: 'Malformed JSON request body',
        requestId: res.headers['x-request-id'],
      });
      expect(res.text).not.toMatch(/position|Unexpected|JSON\.parse/);
    });

    it('oversized body → 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .send({ name: 'x'.repeat(150 * 1024) })
        .expect(413);

      expect((res.body as ErrorBody).error).toMatchObject({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Payload Too Large',
      });
    });

    it('invalid DTO → 422 VALIDATION_FAILED with field details', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .send({ name: 'ab', age: 'old' })
        .expect(422);
      const body = res.body as ErrorBody;

      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'name', rule: 'minLength' }),
          expect.objectContaining({ field: 'age', rule: 'isInt' }),
        ]),
      );
    });

    it('unknown properties → 422 (mass-assignment protection)', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .send({ name: 'mohamed', role: 'ADMIN' })
        .expect(422);

      expect((res.body as ErrorBody).error.details).toEqual([
        expect.objectContaining({ field: 'role', rule: 'whitelistValidation' }),
      ]);
    });

    it('missing body → 422 listing the required fields', async () => {
      const res = await http().post('/api/v1/__probe/echo').expect(422);
      expect((res.body as ErrorBody).error.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ field: 'name' })]),
      );
    });

    it('valid DTO passes through', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .send({ name: 'mohamed', age: 30 })
        .expect(201);
      expect(res.body).toEqual({ name: 'mohamed', age: 30 });
    });

    it('AppException → its status, code and message', async () => {
      const res = await http().get('/api/v1/__probe/conflict').expect(409);
      expect((res.body as ErrorBody).error).toMatchObject({
        statusCode: 409,
        code: 'USERNAME_TAKEN',
        message: 'Username is already taken',
      });
    });

    it('unexpected error → generic 500; details only in the logs', async () => {
      const res = await http().get('/api/v1/__probe/boom').expect(500);
      const requestId = res.headers['x-request-id'];

      expect((res.body as ErrorBody).error).toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
        requestId,
      });
      expect(res.text).not.toMatch(/hunter2|ECONNREFUSED|10\.0\.0\.5|at \w+ \(/);

      const errorLine = await logs.waitFor(
        (line) => line.msg === 'Unhandled exception while processing request',
      );
      expect(JSON.stringify(errorLine.err)).toContain('ECONNREFUSED');
      expect(errorLine.req).toMatchObject({ id: requestId });
    });
  });

  describe('request logging', () => {
    it('writes method, path (no query), route pattern, status and duration', async () => {
      const res = await http().get('/api/v1/__probe/items/42?token=abc123').expect(200);
      const requestId = res.headers['x-request-id'];

      const line = await logs.waitFor(
        (entry) =>
          entry.msg === 'request completed' &&
          (entry.req as { id?: string } | undefined)?.id === requestId,
      );

      expect(line).toMatchObject({
        level: 'info',
        req: { id: requestId, method: 'GET', url: '/api/v1/__probe/items/42' },
        route: '/api/v1/__probe/items/:id',
        res: { statusCode: 200 },
      });
      expect(typeof line.responseTime).toBe('number');
      expect(JSON.stringify(line)).not.toContain('abc123');
    });

    it('logs requests rejected by the body parser, with their request id', async () => {
      const res = await http()
        .post('/api/v1/__probe/echo')
        .set('Content-Type', 'application/json')
        .send('{oops')
        .expect(400);

      const line = await logs.waitFor(
        (entry) => (entry.req as { id?: string } | undefined)?.id === res.headers['x-request-id'],
      );
      expect(line).toMatchObject({ level: 'warn', res: { statusCode: 400 } });
    });
  });

  describe('security headers and CORS', () => {
    it('sets hardening headers and hides the framework', async () => {
      const res = await http().get('/health');

      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['strict-transport-security']).toContain('max-age=');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    it('also sets them on error responses', async () => {
      const res = await http().get('/api/v1/nope');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    });

    it('allows listed origins', async () => {
      const res = await http().get('/health').set('Origin', 'http://allowed.example');
      expect(res.headers['access-control-allow-origin']).toBe('http://allowed.example');
    });

    it('does not allow other origins', async () => {
      const res = await http().get('/health').set('Origin', 'http://evil.example');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('answers preflight requests for listed origins only', async () => {
      const allowed = await http()
        .options('/api/v1/__probe/echo')
        .set('Origin', 'http://allowed.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(allowed.status).toBe(204);
      expect(allowed.headers['access-control-allow-origin']).toBe('http://allowed.example');
      expect(allowed.headers['access-control-max-age']).toBe('600');

      const denied = await http()
        .options('/api/v1/__probe/echo')
        .set('Origin', 'http://evil.example')
        .set('Access-Control-Request-Method', 'POST');
      expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('OpenAPI documentation', () => {
    it('serves the OpenAPI document with the health endpoints', async () => {
      const res = await http().get('/docs/openapi.json').expect(200);
      const document = res.body as { openapi: string; info: { version: string }; paths: object };

      expect(document.openapi).toMatch(/^3\./);
      expect(document.info.version).toBe('1');
      expect(Object.keys(document.paths)).toEqual(
        expect.arrayContaining(['/health', '/health/db', '/health/redis', '/health/ready']),
      );
    });

    it('serves Swagger UI', async () => {
      const res = await http().get('/docs').expect(200);
      expect(res.text).toContain('swagger-ui');
    });
  });
});
