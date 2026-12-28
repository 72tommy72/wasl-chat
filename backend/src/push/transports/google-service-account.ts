import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';

/** The fields of a Google service account key file that FCM needs. */
export interface GoogleServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: KeyObject;
  tokenUri: string;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/**
 * Parses `FCM_SERVICE_ACCOUNT`: the service account JSON key, either as is or base64-encoded
 * (easier to pass through environment variables). Returns undefined when it is not a usable
 * key, without saying why: the value is a secret and must not end up in an error message.
 */
export function parseServiceAccount(raw: string): GoogleServiceAccount | undefined {
  const text = raw.trimStart().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null) return undefined;
  const { project_id, client_email, private_key, token_uri } = json as Record<string, unknown>;
  if (
    typeof project_id !== 'string' ||
    typeof client_email !== 'string' ||
    typeof private_key !== 'string' ||
    project_id === '' ||
    client_email === ''
  ) {
    return undefined;
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(private_key);
  } catch {
    return undefined;
  }
  return {
    projectId: project_id,
    clientEmail: client_email,
    privateKey,
    tokenUri:
      typeof token_uri === 'string' && /^https?:\/\//.test(token_uri)
        ? token_uri
        : DEFAULT_TOKEN_URI,
  };
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const LIFETIME_SECONDS = 3_600;
/** Renew this long before expiry, so a token never expires in flight. */
const RENEW_BEFORE_MS = 5 * 60_000;

/**
 * OAuth 2.0 access tokens for a service account (the JWT bearer grant, RFC 7523), cached until
 * shortly before they expire. Concurrent callers share one request.
 */
export class GoogleAccessTokens {
  private cached: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly account: GoogleServiceAccount,
    private readonly timeoutMs = 10_000,
  ) {}

  async get(): Promise<string> {
    if (this.cached !== undefined && this.cached.expiresAt - RENEW_BEFORE_MS > Date.now()) {
      return this.cached.token;
    }
    this.pending ??= this.mint().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  /** Forgets the cached token (after the API refused it). */
  invalidate(): void {
    this.cached = undefined;
  }

  private async mint(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: this.account.clientEmail,
      scope: SCOPE,
      aud: this.account.tokenUri,
      iat: now,
      exp: now + LIFETIME_SECONDS,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.account.privateKey);
    const response = await fetch(this.account.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature.toString('base64url')}`,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      // The body may echo the request; only the status is safe to report.
      throw new Error(`OAuth token request failed with status ${response.status}`);
    }
    const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== 'string') {
      throw new Error('OAuth token response has no access_token');
    }
    const lifetime = typeof body.expires_in === 'number' ? body.expires_in : LIFETIME_SECONDS;
    this.cached = { token: body.access_token, expiresAt: Date.now() + lifetime * 1000 };
    return body.access_token;
  }
}
