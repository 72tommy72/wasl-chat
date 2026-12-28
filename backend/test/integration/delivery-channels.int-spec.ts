import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { context, trace } from '@opentelemetry/api';
import { RPCType, setRPCMetadata, type RPCMetadata } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import { SMTPServer, type SMTPServerAuthentication } from 'smtp-server';

import { SmtpMailTransport } from '../../src/mail/transports/smtp-mail.transport';
import { httpMetricsMiddleware } from '../../src/observability/http-metrics';
import { MetricsService } from '../../src/observability/metrics.service';
import { stopTracing } from '../../src/observability/trace-context';
import { startWorkerHttp } from '../../src/observability/worker-http';
import { loadTracingSettings, startTracing } from '../../src/tracing';

/** A real SMTP server (smtp-server, the nodemailer project's), with authentication. */
class SmtpSink {
  readonly received: { from: string; to: string[]; raw: string }[] = [];
  private readonly server = new SMTPServer({
    authOptional: false,
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    onAuth: (auth: SMTPServerAuthentication, _session, callback) => {
      if (auth.username === 'mailer' && auth.password === 'mail-secret') {
        callback(null, { user: auth.username });
      } else {
        callback(new Error('Invalid username or password'));
      }
    },
    onRcptTo: (address, _session, callback) => {
      if (address.address.endsWith('@gone.test')) {
        callback(
          Object.assign(new Error(`<${address.address}>: Recipient address rejected`), {
            responseCode: 550,
          }),
        );
      } else {
        callback();
      }
    },
    onData: (stream, session, callback) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        this.received.push({
          from: session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map(({ address }) => address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        callback();
      });
    },
  });

  get port(): number {
    return (this.server.server.address() as AddressInfo).port;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }
}

describe('SMTP mail transport (real SMTP server)', () => {
  const sink = new SmtpSink();
  const mail = {
    to: 'mona@example.com',
    subject: 'Confirm your email address',
    text: 'Open https://app.test/verify-email?token=abc',
    html: '<p>Open <a href="https://app.test/verify-email?token=abc">this link</a></p>',
    template: 'email-verification',
  };

  beforeAll(async () => {
    await sink.start();
  });

  afterAll(async () => {
    await sink.stop();
  });

  it('authenticates and delivers text and HTML with the configured sender', async () => {
    const transport = new SmtpMailTransport(
      `smtp://mailer:mail-secret@127.0.0.1:${String(sink.port)}`,
    );
    try {
      await transport.send(mail, 'Chat <no-reply@chat.test>');
    } finally {
      transport.close();
    }
    const [delivered] = sink.received;
    expect(delivered).toMatchObject({ from: 'no-reply@chat.test', to: ['mona@example.com'] });
    expect(delivered?.raw).toContain('Subject: Confirm your email address');
    expect(delivered?.raw).toContain('Content-Type: text/plain');
    expect(delivered?.raw).toContain('Content-Type: text/html');
  });

  it('fails (so the email job retries) on wrong credentials or an unreachable server', async () => {
    const wrong = new SmtpMailTransport(`smtp://mailer:wrong@127.0.0.1:${String(sink.port)}`);
    await expect(wrong.send(mail, 'no-reply@chat.test')).rejects.toThrow(/Invalid username/);
    wrong.close();
    // A rejected recipient: the server quotes the address, the error (logged) does not.
    const transport = new SmtpMailTransport(
      `smtp://mailer:mail-secret@127.0.0.1:${String(sink.port)}`,
    );
    const rejected = await transport
      .send({ ...mail, to: 'former.user@gone.test' }, 'no-reply@chat.test')
      .catch((error: unknown) => error as Error);
    transport.close();
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toContain('Recipient address rejected');
    expect((rejected as Error).message).not.toContain('former.user');
    expect(rejected).toMatchObject({ responseCode: 550 });
    const down = new SmtpMailTransport('smtp://mailer:mail-secret@127.0.0.1:1');
    await expect(down.send(mail, 'no-reply@chat.test')).rejects.toThrow();
    down.close();
  });
});

describe('Worker HTTP side (health and metrics)', () => {
  const metrics = new MetricsService();

  const get = async (port: number, path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, { headers });
    return { status: response.status, body: await response.text() };
  };

  it('answers health checks and serves job metrics behind the token', async () => {
    metrics.jobs.inc({ queue: 'email', outcome: 'completed' });
    const server = await startWorkerHttp(metrics, {
      port: 0,
      host: '127.0.0.1',
      metricsToken: 'worker-metrics-token-123',
    });
    const { port } = server.address() as AddressInfo;
    try {
      expect(await get(port, '/health')).toEqual({ status: 200, body: '{"status":"up"}' });
      expect((await get(port, '/metrics')).status).toBe(401);
      expect((await get(port, '/metrics', { Authorization: 'Bearer nope' })).status).toBe(401);
      const scraped = await get(port, '/metrics', {
        Authorization: 'Bearer worker-metrics-token-123',
      });
      expect(scraped.status).toBe(200);
      expect(scraped.body).toContain('chat_jobs_total{queue="email",outcome="completed"} 1');
      expect((await get(port, '/elsewhere')).status).toBe(404);
      const posted = await fetch(`http://127.0.0.1:${String(port)}/health`, { method: 'POST' });
      expect(posted.status).toBe(405);
    } finally {
      server.close();
    }
  });

  it('has no metrics route without a token', async () => {
    const server = await startWorkerHttp(metrics, {
      port: 0,
      host: '127.0.0.1',
      metricsToken: undefined,
    });
    const { port } = server.address() as AddressInfo;
    try {
      expect((await get(port, '/metrics')).status).toBe(404);
      expect((await get(port, '/health')).status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('Tracing setup', () => {
  afterEach(async () => {
    await stopTracing();
  });

  it('reads only OTEL_* settings from .env, without overriding the environment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chat-tracing-'));
    const path = join(dir, '.env');
    try {
      await writeFile(
        path,
        [
          'OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318',
          'OTEL_SERVICE_NAME=from-file',
          'OTEL_TRACES_SAMPLER=',
          'JWT_ACCESS_SECRET=not-for-tracing',
        ].join('\n'),
      );
      const env: NodeJS.ProcessEnv = { NODE_ENV: 'development', OTEL_SERVICE_NAME: 'from-env' };
      loadTracingSettings(env, path);
      expect(env).toEqual({
        NODE_ENV: 'development',
        OTEL_SERVICE_NAME: 'from-env',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      });

      const testEnv: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
      loadTracingSettings(testEnv, path);
      expect(testEnv).toEqual({ NODE_ENV: 'test' });
      const noFile: NodeJS.ProcessEnv = {};
      loadTracingSettings(noFile, join(dir, 'missing.env'));
      expect(noFile).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stays off unless an OTLP endpoint is configured', () => {
    expect(startTracing({})).toBe(false);
    expect(
      startTracing({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_SDK_DISABLED: 'true',
      }),
    ).toBe(false);
  });

  it('exports spans with the service name and flushes them on shutdown', async () => {
    // Keeps what it receives (the SDK's in-memory exporter forgets everything on shutdown).
    const exported: ReadableSpan[] = [];
    const exporter: SpanExporter = {
      export: (spans, done) => {
        exported.push(...spans);
        done({ code: 0 });
      },
      shutdown: () => Promise.resolve(),
    };
    expect(startTracing({ OTEL_SERVICE_NAME: 'chat-test' }, { exporter })).toBe(true);
    const span = trace.getTracer('test').startSpan('unit of work');
    span.setAttribute('chat.request_id', 'req-1');
    span.end();
    await stopTracing(); // flushes the batch
    const [first] = exported;
    expect(first?.name).toBe('unit of work');
    expect(first?.attributes['chat.request_id']).toBe('req-1');
    expect(first?.resource.attributes['service.name']).toBe('chat-test');
  });

  it('names request spans after the matched route pattern, never the raw URL', () => {
    expect(
      startTracing(
        {},
        { exporter: { export: () => undefined, shutdown: () => Promise.resolve() } },
      ),
    ).toBe(true);
    const metrics = new MetricsService();
    const handle = (route: string | undefined) => {
      const metadata: RPCMetadata = {
        type: RPCType.HTTP,
        span: trace.getTracer('test').startSpan('GET'),
      };
      const response = Object.assign(new EventEmitter(), { statusCode: 200 });
      const request = {
        method: 'GET',
        path: '/api/v1/conversations/2b1d',
        ...(route === undefined ? {} : { route: { path: route } }),
      };
      context.with(setRPCMetadata(context.active(), metadata), () => {
        httpMetricsMiddleware(metrics)(request as never, response as never, () => undefined);
      });
      response.emit('finish');
      return metadata.route;
    };
    expect(handle('/api/v1/conversations/:id')).toBe('/api/v1/conversations/:id');
    // Unmatched URLs (404s) keep the bare method name: no attacker-chosen paths in span names.
    expect(handle(undefined)).toBeUndefined();
    expect(handle('*path')).toBeUndefined();
  });
});
