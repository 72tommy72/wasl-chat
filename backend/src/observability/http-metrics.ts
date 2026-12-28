import type { NextFunction, Request, Response } from 'express';

import { requestProps } from '../common/logging/http-logger';
import type { MetricsService } from './metrics.service';
import { captureHttpRoute } from './trace-context';

/** Requests without a matching route share one label value, so unknown URLs cannot add series. */
const UNMATCHED = 'unmatched';
/** Nest's catch-all route, which answers 404 for every URL nothing else matched. */
const NOT_FOUND_ROUTE = '*path';

/**
 * Express middleware recording request count and duration per route pattern. Mounted first, so
 * every response is counted, including body-parser errors and 404s. Scrapes of /metrics itself
 * are not counted. The same route pattern names the request's trace span.
 */
export function httpMetricsMiddleware(metrics: MetricsService) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (request.path === '/metrics') {
      next();
      return;
    }
    const stop = metrics.httpDuration.startTimer();
    const nameSpan = captureHttpRoute();
    response.once('finish', () => {
      const matched = requestProps(request).route;
      const route = matched === undefined || matched === NOT_FOUND_ROUTE ? UNMATCHED : matched;
      if (route !== UNMATCHED) nameSpan(route);
      const labels = { method: request.method, route };
      stop(labels);
      metrics.httpRequests.inc({ ...labels, status: String(response.statusCode) });
    });
    next();
  };
}
