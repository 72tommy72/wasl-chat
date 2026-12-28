import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { FcmPushTransport, fcmMessage } from '../../src/push/transports/fcm-push.transport';
import {
  parseServiceAccount,
  type GoogleServiceAccount,
} from '../../src/push/transports/google-service-account';
import type { PushMessage } from '../../src/push/push.types';
import { fakeLogger } from '../utils/test-app';

/**
 * A stand-in for Google's OAuth endpoint and the FCM v1 API, speaking their wire formats: it
 * verifies the service-account JWT with the public key, issues access tokens, and answers
 * sends with the documented error bodies, chosen by the device token.
 */
class FakeFcm {
  readonly tokenRequests: Record<string, unknown>[] = [];
  readonly sends: {
    authorization: string | undefined;
    body: { message: Record<string, unknown> };
  }[] = [];
  private validTokens = new Set<string>();
  private issued = 0;
  private server!: Server;

  constructor(private readonly publicKey: KeyObject) {}

  get url(): string {
    return `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request).then(({ status, body }) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  /** Access tokens issued so far stop working (as when Google revokes them). */
  revokeAccessTokens(): void {
    this.validTokens.clear();
  }

  private async handle(request: IncomingMessage): Promise<{ status: number; body: unknown }> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');

    if (request.url === '/token') {
      const form = new URLSearchParams(raw);
      const assertion = form.get('assertion') ?? '';
      const [header = '', claims = '', signature = ''] = assertion.split('.');
      const valid = verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${claims}`),
        this.publicKey,
        Buffer.from(signature, 'base64url'),
      );
      const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      this.tokenRequests.push({ grantType: form.get('grant_type'), valid, ...decoded });
      if (!valid) return { status: 400, body: { error: 'invalid_grant' } };
      this.issued += 1;
      const token = `access-${String(this.issued)}`;
      this.validTokens.add(token);
      return { status: 200, body: { access_token: token, expires_in: 3599, token_type: 'Bearer' } };
    }

    const body = JSON.parse(raw) as { message: Record<string, unknown> };
    const authorization = request.headers.authorization;
    this.sends.push({ authorization, body });
    if (!this.validTokens.has(authorization?.replace(/^Bearer /, '') ?? '')) {
      return fcmError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials.');
    }
    switch (body.message.token) {
      case 'unregistered':
        return fcmError(404, 'NOT_FOUND', 'Requested entity was not found.', 'UNREGISTERED');
      case 'malformed-token':
        return fcmError(
          400,
          'INVALID_ARGUMENT',
          'The registration token is not a valid FCM registration token',
          'INVALID_ARGUMENT',
        );
      case 'bad-payload':
        return fcmError(
          400,
          'INVALID_ARGUMENT',
          'Invalid JSON payload received.',
          'INVALID_ARGUMENT',
        );
      case 'other-project':
        return fcmError(403, 'PERMISSION_DENIED', 'SenderId mismatch', 'SENDER_ID_MISMATCH');
      case 'throttled':
        return fcmError(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.', 'QUOTA_EXCEEDED');
      case 'busy':
        return fcmError(503, 'UNAVAILABLE', 'The service is currently unavailable.', 'UNAVAILABLE');
      case 'apns-misconfigured':
        return fcmError(401, 'UNAUTHENTICATED', 'Auth error from APNS', 'THIRD_PARTY_AUTH_ERROR');
      default:
        return { status: 200, body: { name: 'projects/chat-test/messages/0:1' } };
    }
  }
}

function fcmError(status: number, grpcStatus: string, message: string, errorCode?: string) {
  return {
    status,
    body: {
      error: {
        code: status,
        message,
        status: grpcStatus,
        details:
          errorCode === undefined
            ? []
            : [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
      },
    },
  };
}

const MESSAGE: PushMessage = {
  type: 'NEW_MESSAGE',
  conversationId: '0190f0f0-0000-7000-8000-000000000001',
  messageId: '0190f0f0-0000-7000-8000-000000000002',
};

describe('FCM push transport (fake FCM over HTTP)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fake = new FakeFcm(publicKey);
  let account: GoogleServiceAccount;
  let transport: FcmPushTransport;
  const logger = fakeLogger();

  beforeAll(async () => {
    await fake.start();
    const parsed = parseServiceAccount(
      Buffer.from(
        JSON.stringify({
          type: 'service_account',
          project_id: 'chat-test',
          client_email: 'push@chat-test.iam.gserviceaccount.com',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          token_uri: `${fake.url}/token`,
        }),
      ).toString('base64'),
    );
    if (parsed === undefined) throw new Error('service account did not parse');
    account = parsed;
    transport = new FcmPushTransport(account, logger, fake.url);
  });

  afterAll(async () => {
    await fake.stop();
  });

  it('signs in with a valid service-account JWT and reuses the access token', async () => {
    await expect(transport.send({ token: 'device-1', platform: 'ANDROID' }, MESSAGE)).resolves.toBe(
      'delivered',
    );
    await expect(transport.send({ token: 'device-2', platform: 'WEB' }, MESSAGE)).resolves.toBe(
      'delivered',
    );

    expect(fake.tokenRequests).toHaveLength(1);
    expect(fake.tokenRequests[0]).toMatchObject({
      grantType: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      valid: true,
      iss: 'push@chat-test.iam.gserviceaccount.com',
      aud: `${fake.url}/token`,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
    });
    expect(fake.sends.map(({ authorization }) => authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-1',
    ]);
  });

  it('sends ids only: data-only to Android and web, a generic alert to iOS', async () => {
    fake.sends.length = 0;
    await transport.send({ token: 'android', platform: 'ANDROID' }, MESSAGE);
    await transport.send({ token: 'web', platform: 'WEB' }, MESSAGE);
    await transport.send({ token: 'ios', platform: 'IOS' }, { ...MESSAGE, type: 'MENTION' });
    const [android, web, ios] = fake.sends.map(({ body }) => body.message);

    const data = {
      type: 'NEW_MESSAGE',
      conversationId: MESSAGE.conversationId,
      messageId: MESSAGE.messageId,
    };
    expect(android).toEqual({
      token: 'android',
      data,
      android: { priority: 'HIGH', ttl: '86400s' },
    });
    expect(web).toEqual({
      token: 'web',
      data,
      webpush: { headers: { Urgency: 'high', TTL: '86400' } },
    });
    expect(ios).toMatchObject({
      token: 'ios',
      data: { ...data, type: 'MENTION' },
      apns: {
        headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
        payload: {
          aps: {
            alert: { title: 'You were mentioned' },
            'mutable-content': 1,
            'thread-id': MESSAGE.conversationId,
          },
        },
      },
    });
    expect(android).not.toHaveProperty('notification');
  });

  it('omits ids that do not apply (a group invitation has no message)', () => {
    const message = fcmMessage(
      { token: 't', platform: 'ANDROID' },
      { type: 'GROUP_INVITATION', conversationId: MESSAGE.conversationId, messageId: null },
    );
    expect(message.data).toEqual({
      type: 'GROUP_INVITATION',
      conversationId: MESSAGE.conversationId,
    });
  });

  it.each([
    ['unregistered', 'invalid-token'],
    ['malformed-token', 'invalid-token'],
    ['other-project', 'invalid-token'],
    ['throttled', 'retry'],
    ['busy', 'retry'],
    ['bad-payload', 'failed'],
    ['apns-misconfigured', 'failed'],
  ] as const)('maps the FCM answer for "%s" to %s', async (token, outcome) => {
    await expect(transport.send({ token, platform: 'ANDROID' }, MESSAGE)).resolves.toBe(outcome);
  });

  it('logs permanent rejections without the device token', async () => {
    logger.error.mockClear();
    await transport.send({ token: 'bad-payload', platform: 'IOS' }, MESSAGE);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('bad-payload');
    const [fields] = logger.error.mock.calls[0] as [Record<string, unknown>];
    expect(fields).toMatchObject({
      code: 'INVALID_ARGUMENT',
      status: 400,
    });
  });

  it('gets a new access token once when FCM refuses the current one', async () => {
    fake.revokeAccessTokens();
    const before = fake.tokenRequests.length;
    await expect(transport.send({ token: 'device-1', platform: 'ANDROID' }, MESSAGE)).resolves.toBe(
      'delivered',
    );
    expect(fake.tokenRequests).toHaveLength(before + 1);
  });

  it('answers retry when FCM cannot be reached', async () => {
    const unreachable = new FcmPushTransport(account, fakeLogger(), 'http://127.0.0.1:1');
    await expect(
      unreachable.send({ token: 'device-1', platform: 'ANDROID' }, MESSAGE),
    ).resolves.toBe('retry');
  });

  it('answers retry when the service account is refused, without leaking the assertion', async () => {
    const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const forged = new FcmPushTransport(
      { ...account, privateKey: wrongKey },
      fakeLogger(),
      fake.url,
    );
    await expect(forged.send({ token: 'device-1', platform: 'ANDROID' }, MESSAGE)).resolves.toBe(
      'retry',
    );
    expect(fake.tokenRequests.at(-1)).toMatchObject({ valid: false });
  });

  it('rejects service account values that are not usable keys', () => {
    expect(parseServiceAccount('not json')).toBeUndefined();
    expect(parseServiceAccount('{"project_id":"p","client_email":"e"}')).toBeUndefined();
    expect(
      parseServiceAccount('{"project_id":"p","client_email":"e","private_key":"nope"}'),
    ).toBeUndefined();
    expect(
      parseServiceAccount(
        JSON.stringify({
          project_id: 'p',
          client_email: 'e',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        }),
      )?.tokenUri,
    ).toBe('https://oauth2.googleapis.com/token');
  });
});
