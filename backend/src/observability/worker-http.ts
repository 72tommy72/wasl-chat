import { createServer, type Server } from 'node:http';

import { isMetricsAuthorized, metricsAuthorization } from './metrics-auth';
import type { MetricsService } from './metrics.service';

/**
 * The worker's small HTTP side (WORKER_HTTP_PORT): `GET /health` for liveness probes and the
 * container health check, and `GET /metrics` behind METRICS_TOKEN, like the API's. Job counters
 * and durations exist only in the process that runs the jobs, so this is where they are scraped.
 */
export async function startWorkerHttp(
  metrics: MetricsService,
  options: { port: number; host: string; metricsToken: string | undefined },
): Promise<Server> {
  const expected = metricsAuthorization(options.metricsToken);
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?', 1)[0];
    const reply = (status: number, type: string, body: string) => {
      response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      response.end(body);
    };
    const json = (status: number, body: unknown) => {
      reply(status, 'application/json; charset=utf-8', JSON.stringify(body));
    };
    if (request.method !== 'GET') {
      json(405, { status: 'method not allowed' });
      return;
    }
    if (path === '/health') {
      json(200, { status: 'up' });
      return;
    }
    if (path === '/metrics' && expected !== undefined) {
      if (!isMetricsAuthorized(expected, request.headers.authorization)) {
        json(401, { status: 'a valid metrics token is required' });
        return;
      }
      void metrics.render().then(
        ({ contentType, body }) => {
          reply(200, contentType, body);
        },
        () => {
          json(500, { status: 'metrics unavailable' });
        },
      );
      return;
    }
    json(404, { status: 'not found' });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
