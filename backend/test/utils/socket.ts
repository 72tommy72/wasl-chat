import type { AddressInfo } from 'node:net';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { io, type ManagerOptions, type Socket, type SocketOptions } from 'socket.io-client';

export interface AckBody<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code: string; message: string; details?: { field?: string; rule?: string }[] };
}

export interface ConnectError extends Error {
  data?: { code: string; message: string };
}

const open = new Set<Socket>();

export function socketUrl(app: NestExpressApplication): string {
  const address = app.getHttpServer().address() as AddressInfo;
  return `http://127.0.0.1:${String(address.port)}`;
}

/** Connects a Socket.IO client and resolves once the server accepted the handshake. */
export async function connectSocket(
  app: NestExpressApplication,
  token: string | undefined,
  options: Partial<ManagerOptions & SocketOptions> = {},
): Promise<Socket> {
  const socket = io(socketUrl(app), {
    path: '/socket.io',
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    auth: token === undefined ? {} : { token },
    ...options,
  });
  open.add(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      resolve();
    });
    socket.once('connect_error', (error) => {
      reject(error);
    });
  });
  return socket;
}

/** The handshake error the server answered with. */
export async function connectError(
  app: NestExpressApplication,
  token: string | undefined,
  options: Partial<ManagerOptions & SocketOptions> = {},
): Promise<ConnectError> {
  try {
    await connectSocket(app, token, options);
  } catch (error: unknown) {
    return error as ConnectError;
  }
  throw new Error('Expected the connection to be refused');
}

export async function emitAck<T = unknown>(
  socket: Socket,
  event: string,
  payload: unknown,
): Promise<AckBody<T>> {
  return (await socket.timeout(3_000).emitWithAck(event, payload)) as AckBody<T>;
}

/** Resolves with the next `event` received (rejects after the timeout). */
export function nextEvent<T = unknown>(
  socket: Socket,
  event: string,
  timeoutMs = 3_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`No "${event}" event within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    const listener = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, listener);
  });
}

/** Collects every `event` received from now on. */
export function collect<T = unknown>(socket: Socket, event: string): T[] {
  const received: T[] = [];
  socket.on(event, (payload: T) => {
    received.push(payload);
  });
  return received;
}

export function disconnected(socket: Socket, timeoutMs = 3_000): Promise<string> {
  if (socket.disconnected) return Promise.resolve('already disconnected');
  return nextEvent<string>(socket, 'disconnect', timeoutMs);
}

export function closeAllSockets(): void {
  for (const socket of open) socket.disconnect();
  open.clear();
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
