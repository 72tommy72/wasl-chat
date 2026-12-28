import { Injectable } from '@nestjs/common';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
  type CollectFunction,
} from 'prom-client';

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/**
 * Prometheus metrics of this process (`GET /metrics`, docs/observability.md).
 *
 * Label values are always bounded sets — route patterns, event names, queue names, outcomes —
 * never ids, user input or raw URLs, so the number of time series stays fixed.
 * Gauges that describe dependencies (pool, Redis, queue depth) are read when Prometheus scrapes,
 * through collectors registered by the services that own them.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequests = new Counter({
    name: 'chat_http_requests_total',
    help: 'HTTP requests by method, route pattern and status code',
    labelNames: ['method', 'route', 'status'] as const,
    registers: [this.registry],
  });

  readonly httpDuration = new Histogram({
    name: 'chat_http_request_duration_seconds',
    help: 'HTTP request duration, from the first byte received to the response finished',
    labelNames: ['method', 'route'] as const,
    buckets: SECONDS,
    registers: [this.registry],
  });

  readonly wsConnections = new Gauge({
    name: 'chat_ws_connections',
    help: 'WebSocket connections open on this instance',
    registers: [this.registry],
  });

  readonly wsEvents = new Counter({
    name: 'chat_ws_events_total',
    help: 'Client WebSocket events by event name and outcome (ok, rejected, error)',
    labelNames: ['event', 'outcome'] as const,
    registers: [this.registry],
  });

  readonly wsEventDuration = new Histogram({
    name: 'chat_ws_event_duration_seconds',
    help: 'Time from a client event to its acknowledgement',
    labelNames: ['event'] as const,
    buckets: SECONDS,
    registers: [this.registry],
  });

  readonly realtimePushes = new Counter({
    name: 'chat_realtime_pushes_total',
    help: 'Server events pushed, counted per recipient user',
    labelNames: ['event'] as const,
    registers: [this.registry],
  });

  readonly messagesCreated = new Counter({
    name: 'chat_messages_created_total',
    help: 'Messages persisted (REST, WebSocket, scheduled and forwarded)',
    registers: [this.registry],
  });

  readonly jobs = new Counter({
    name: 'chat_jobs_total',
    help: 'Background jobs processed by this process, by queue and outcome',
    labelNames: ['queue', 'outcome'] as const,
    registers: [this.registry],
  });

  readonly jobDuration = new Histogram({
    name: 'chat_job_duration_seconds',
    help: 'Background job processing time',
    labelNames: ['queue'] as const,
    buckets: SECONDS,
    registers: [this.registry],
  });

  readonly pushDeliveries = new Counter({
    name: 'chat_push_deliveries_total',
    help: 'Device pushes handed to the push provider, by outcome',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly malwareScans = new Counter({
    name: 'chat_malware_scans_total',
    help: 'Uploads scanned for malware, by outcome (clean, infected, unavailable)',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly rateLimited = new Counter({
    name: 'chat_rate_limited_total',
    help: 'Requests and events refused by a rate limit, by rule',
    labelNames: ['rule'] as const,
    registers: [this.registry],
  });

  readonly logins = new Counter({
    name: 'chat_auth_logins_total',
    help: 'Sign-in attempts by outcome',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly errors = new Counter({
    name: 'chat_errors_total',
    help: 'Unexpected errors by source (http, websocket, job, event, process)',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });

  constructor() {
    // Standard process and Node.js metrics (CPU, memory, event loop lag, GC, handles).
    collectDefaultMetrics({ register: this.registry });
  }

  /** A gauge whose value is read at scrape time (dependency state owned by another service). */
  gauge<L extends string>(
    name: string,
    help: string,
    labelNames: readonly L[],
    collect: CollectFunction<Gauge<L>>,
  ): Gauge<L> {
    return new Gauge({ name, help, labelNames, collect, registers: [this.registry] });
  }

  async render(): Promise<{ contentType: string; body: string }> {
    return { contentType: this.registry.contentType, body: await this.registry.metrics() };
  }
}
