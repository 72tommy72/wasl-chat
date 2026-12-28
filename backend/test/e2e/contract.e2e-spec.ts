import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { createTestApp } from '../utils/test-app';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

interface Operation {
  summary?: string;
  tags?: string[];
  security?: Record<string, unknown>[];
  responses?: Record<string, unknown>;
}
interface Document {
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
}

/**
 * Every route that works without an access token. Adding one is a security decision: it must be
 * added here too, or this suite fails.
 */
const PUBLIC_ROUTES = new Set([
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/verify-email',
  'POST /api/v1/auth/resend-verification',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/forgot-password',
  'POST /api/v1/auth/reset-password',
  // Capability URLs: a random file name, or an HMAC signature, is the credential.
  'GET /api/v1/avatars/{file}',
  'GET /api/v1/attachments/{attachmentId}/content',
  'GET /api/v1/attachments/{attachmentId}/thumbnail',
  // Its own bearer token (METRICS_TOKEN), checked by the controller; 404 when not configured.
  'GET /metrics',
  // Probes.
  'GET /health',
  'GET /health/db',
  'GET /health/redis',
  'GET /health/ready',
]);

/**
 * The API contract as a whole, derived from the OpenAPI document Nest builds from the
 * controllers: every route is protected unless it is listed above, and every route is
 * documented.
 */
describe('API contract (e2e)', () => {
  let app: NestExpressApplication;
  let operations: {
    key: string;
    method: (typeof METHODS)[number];
    path: string;
    operation: Operation;
  }[];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await createTestApp();
    const document = (await http().get('/docs/openapi.json').expect(200)).body as Document;
    operations = Object.entries(document.paths).flatMap(([path, item]) =>
      METHODS.filter((method) => method in item).map((method) => ({
        key: `${method.toUpperCase()} ${path}`,
        method,
        path,
        operation: item[method] ?? {},
      })),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('documents a substantial API (sanity check of the enumeration)', () => {
    expect(operations.length).toBeGreaterThan(60);
    for (const route of PUBLIC_ROUTES) {
      expect(operations.map(({ key }) => key)).toContain(route);
    }
  });

  it('refuses every non-public route without an access token (secure by default)', async () => {
    const failures: string[] = [];
    for (const { key, method, path } of operations) {
      if (PUBLIC_ROUTES.has(key)) continue;
      const url = path.replace(/\{[^}]+\}/g, () => randomUUID());
      const res = await http()[method](url);
      const code = (res.body as { error?: { code?: string } }).error?.code;
      if (res.status !== 401 || code !== 'AUTH_REQUIRED') {
        failures.push(`${key} → ${String(res.status)} ${String(code)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('serves the public routes without a token', async () => {
    const failures: string[] = [];
    for (const { key, method, path } of operations) {
      if (!PUBLIC_ROUTES.has(key)) continue;
      const url = path.replace(/\{[^}]+\}/g, () => randomUUID());
      const res = await http()[method](url);
      if (res.status === 401) failures.push(`${key} → 401`);
    }
    expect(failures).toEqual([]);
  });

  it('declares bearer authentication on exactly the protected routes', () => {
    const mismatched = operations
      .filter(({ key, operation }) => {
        const documentedAsProtected = (operation.security ?? []).some((entry) => 'bearer' in entry);
        return documentedAsProtected === PUBLIC_ROUTES.has(key);
      })
      .map(({ key }) => key);
    expect(mismatched).toEqual([]);
  });

  it('gives every operation a summary, a tag and a success response', () => {
    const incomplete = operations
      .filter(({ operation }) => {
        const success = Object.keys(operation.responses ?? {}).some((status) =>
          /^2\d\d$/.test(status),
        );
        return (
          (operation.summary ?? '').trim() === '' || (operation.tags ?? []).length === 0 || !success
        );
      })
      .map(({ key }) => key);
    expect(incomplete).toEqual([]);
  });
});
