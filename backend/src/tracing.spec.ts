import type { ClientRequest } from 'node:http';

import { isUntraced, redactFetch, redactIncoming, redactOutgoing } from './tracing';

/** A span that only records its attributes. */
function recordingSpan() {
  const attributes: Record<string, unknown> = {};
  return {
    attributes,
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return this as never;
    },
  };
}

const SIGNED = '/api/v1/attachments/0190/content?exp=1790884800&sig=c2lnbmF0dXJl';

describe('tracing request hooks', () => {
  it('skips health checks and metric scrapes only', () => {
    expect(isUntraced('/health')).toBe(true);
    expect(isUntraced('/health/ready?verbose=1')).toBe(true);
    expect(isUntraced('/metrics')).toBe(true);
    expect(isUntraced('/healthy')).toBe(false);
    expect(isUntraced('/metrics/other')).toBe(false);
    expect(isUntraced('/api/v1/conversations')).toBe(false);
    expect(isUntraced(undefined)).toBe(false);
  });

  it('records incoming paths without the query string (signed media URLs)', () => {
    const span = recordingSpan();
    redactIncoming(span, { url: SIGNED, headers: { host: 'api.example.com' } });
    expect(span.attributes).toEqual({
      'http.target': '/api/v1/attachments/0190/content',
      'url.path': '/api/v1/attachments/0190/content',
      'url.query': '',
      'http.url': 'http://api.example.com/api/v1/attachments/0190/content',
    });

    const hostless = recordingSpan();
    redactIncoming(hostless, { url: undefined, headers: {} });
    expect(hostless.attributes['http.url']).toBe('http://localhost/');
  });

  it('records outgoing URLs with their port and without the query string', () => {
    const request = (host: string | undefined) =>
      ({
        protocol: 'https:',
        host: 'bucket.s3.example.com',
        path: '/attachments/2026/10/key?x-id=GetObject&X-Amz-Signature=abc',
        getHeader: (name: string) => (name === 'host' ? host : undefined),
      }) as unknown as ClientRequest;

    const withPort = recordingSpan();
    redactOutgoing(withPort, request('minio.internal:9000'));
    expect(withPort.attributes).toEqual({
      'url.full': 'https://minio.internal:9000/attachments/2026/10/key',
      'http.url': 'https://minio.internal:9000/attachments/2026/10/key',
    });

    const plain = recordingSpan();
    redactOutgoing(plain, request(undefined));
    expect(plain.attributes['url.full']).toBe(
      'https://bucket.s3.example.com/attachments/2026/10/key',
    );
  });

  it('records fetch URLs without the query string', () => {
    const span = recordingSpan();
    redactFetch(span, {
      origin: 'https://fcm.googleapis.com',
      path: '/v1/projects/chat/messages:send?key=secret',
    });
    expect(span.attributes).toEqual({
      'url.full': 'https://fcm.googleapis.com/v1/projects/chat/messages:send',
      'url.query': '',
    });
    expect(JSON.stringify(span.attributes)).not.toContain('secret');
  });
});
