import { API_BASE } from './config';
import type { Me, TokenPair } from './types';

export interface ErrorDetail { field?: string; rule?: string; message: string }

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: ErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Message for people: field errors are more useful than "Validation failed". */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'VALIDATION_FAILED' && error.details[0]) return error.details[0].message;
    return error.message;
  }
  return 'Something went wrong. Try again.';
}

const KEY = 'wasl.tokens';

/** "Remember this device" keeps the session in localStorage; otherwise it ends with the tab. */
function stores(): Storage[] {
  return [window.sessionStorage, window.localStorage];
}

export function readTokens(): TokenPair | null {
  try {
    for (const store of stores()) {
      const raw = store.getItem(KEY);
      if (raw) return JSON.parse(raw) as TokenPair;
    }
  } catch {
    /* storage disabled */
  }
  return null;
}

export function writeTokens(tokens: TokenPair | null, remember?: boolean): void {
  try {
    const [session, local] = stores() as [Storage, Storage];
    const useSession = remember === undefined ? session.getItem(KEY) !== null : !remember;
    session.removeItem(KEY);
    if (!tokens) local.removeItem(KEY);
    else if (useSession) session.setItem(KEY, JSON.stringify(tokens));
    else local.setItem(KEY, JSON.stringify(tokens));
    if (tokens && useSession && remember === false) local.removeItem(KEY);
  } catch {
    /* storage disabled: the session lasts until reload */
  }
}

type SignedOutHandler = (reason: string) => void;
let onSignedOut: SignedOutHandler = () => undefined;
export function setSignedOutHandler(handler: SignedOutHandler): void {
  onSignedOut = handler;
}

async function toError(response: Response): Promise<ApiError> {
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: ErrorDetail[] };
    };
    return new ApiError(
      response.status,
      body.error?.code ?? 'UNKNOWN',
      body.error?.message ?? response.statusText,
      body.error?.details ?? [],
    );
  } catch {
    return new ApiError(response.status, 'UNKNOWN', response.statusText || 'Request failed');
  }
}

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the server. Is the backend running?');
  }
}

const expiresSoon = (iso: string): boolean => Date.parse(iso) - Date.now() < 30_000;

let refreshing: Promise<string> | null = null;

/**
 * Refresh tokens rotate and a reused one ends the session, so only one refresh may run at a time
 * across every tab of this browser.
 */
export function refreshAccessToken(staleToken?: string): Promise<string> {
  refreshing ??= withLock(async () => {
    const current = readTokens();
    if (!current) throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue');
    // Another tab may have refreshed while we waited for the lock.
    if (current.accessToken !== staleToken && !expiresSoon(current.accessTokenExpiresAt)) {
      return current.accessToken;
    }
    const response = await send(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: current.refreshToken }),
    });
    if (!response.ok) {
      const error = await toError(response);
      if (response.status === 401 || response.status === 403) {
        writeTokens(null);
        onSignedOut(error.code);
      }
      throw error;
    }
    const tokens = (await response.json()) as TokenPair;
    writeTokens(tokens);
    return tokens.accessToken;
  }).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function withLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return (await navigator.locks.request('wasl.refresh', task)) as T;
  }
  return task();
}

export async function getAccessToken(): Promise<string> {
  const tokens = readTokens();
  if (!tokens) throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue');
  return expiresSoon(tokens.accessTokenExpiresAt) ? refreshAccessToken() : tokens.accessToken;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Public routes (sign-in, registration…) send no token. */
  anonymous?: boolean;
  keepalive?: boolean;
}

export async function api<T = void>(path: string, options: RequestOptions = {}): Promise<T> {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const run = async (token: string | null) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const isForm = options.body instanceof FormData;
    if (options.body !== undefined && !isForm) headers['content-type'] = 'application/json';
    return send(url.toString(), {
      method: options.method ?? 'GET',
      headers,
      keepalive: options.keepalive,
      body:
        options.body === undefined ? undefined
        : isForm ? (options.body as FormData)
        : JSON.stringify(options.body),
    });
  };

  let token = options.anonymous ? null : await getAccessToken();
  let response = await run(token);
  if (response.status === 401 && token) {
    token = await refreshAccessToken(token);
    response = await run(token);
    if (response.status === 401) {
      const error = await toError(response);
      // A wrong password on a protected action is not an ended session.
      if (error.code !== 'INVALID_CREDENTIALS') {
        writeTokens(null);
        onSignedOut(error.code);
      }
      throw error;
    }
  }
  if (!response.ok) throw await toError(response);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Multipart upload with progress (fetch cannot report it). */
export async function upload<T>(
  path: string,
  file: Blob,
  fileName: string,
  options: { method?: 'POST' | 'PUT'; fields?: Record<string, string>; onProgress?: (percent: number) => void; signal?: AbortSignal } = {},
): Promise<T> {
  const token = await getAccessToken();
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method ?? 'POST', `${API_BASE}${path}`);
    xhr.setRequestHeader('authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let body: unknown;
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
      } catch {
        body = undefined;
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body as T);
      const error = (body as { error?: { code: string; message: string; details?: ErrorDetail[] } } | undefined)?.error;
      reject(new ApiError(xhr.status, error?.code ?? 'UNKNOWN', error?.message ?? 'Upload failed', error?.details));
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Upload failed. Check your connection.'));
    xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Upload cancelled'));
    options.signal?.addEventListener('abort', () => xhr.abort());
    const form = new FormData();
    for (const [key, value] of Object.entries(options.fields ?? {})) form.append(key, value);
    form.append('file', file, fileName);
    xhr.send(form);
  });
}

export function deviceName(): string {
  const ua = navigator.userAgent;
  const browser =
    /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os =
    /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
    : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'this device';
  return `${browser} on ${os}`;
}

export async function signIn(email: string, password: string, remember = true, captchaToken?: string): Promise<Me> {
  const result = await api<{ user: Me; tokens: TokenPair }>('/auth/login', {
    method: 'POST',
    anonymous: true,
    body: { email, password, deviceName: deviceName(), ...(captchaToken ? { captchaToken } : {}) },
  });
  writeTokens(result.tokens, remember);
  return result.user;
}
