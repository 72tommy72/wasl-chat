import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * The EICAR anti-virus test string, assembled at run time so that this source file itself is
 * not flagged by a developer's virus scanner.
 */
export const EICAR = Buffer.from(
  'WDVPIVAlQEFQWzRcUFpYNTQoUF4pN0NDKTd9JEVJQ0FSLVNUQU5EQVJELUFOVElWSVJVUy1URVNULUZJTEUhJEgrSCo=',
  'base64',
).toString('latin1');

const portOf = (server: HttpServer | TcpServer) => (server.address() as AddressInfo).port;

/**
 * A clamd speaking the INSTREAM protocol: reports EICAR as found, everything else as clean.
 * `mode` simulates a scanner that refuses large streams or never answers.
 */
export class FakeClamd {
  readonly scanned: Buffer[] = [];
  mode: 'normal' | 'size-limit' | 'silent' = 'normal';
  private readonly server: TcpServer = createTcpServer((socket) => {
    this.handle(socket);
  });

  get port(): number {
    return portOf(this.server);
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  private handle(socket: Socket): void {
    let buffer = Buffer.alloc(0);
    let commandRead = false;
    const data: Buffer[] = [];
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!commandRead) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        if (buffer.toString('latin1', 0, end) !== 'zINSTREAM') {
          socket.end('UNKNOWN COMMAND\0');
          return;
        }
        commandRead = true;
        buffer = buffer.subarray(end + 1);
      }
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (length === 0) {
          const file = Buffer.concat(data);
          this.scanned.push(file);
          if (this.mode === 'silent') return;
          socket.end(
            file.toString('latin1').includes(EICAR)
              ? 'stream: Win.Test.EICAR_HDB-1 FOUND\0'
              : 'stream: OK\0',
          );
          return;
        }
        if (buffer.length < 4 + length) return;
        data.push(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length);
        if (this.mode === 'size-limit') {
          socket.end('INSTREAM size limit exceeded. ERROR\0');
          return;
        }
      }
    });
  }
}

/**
 * A CAPTCHA `siteverify` endpoint (Turnstile and hCaptcha share the format): the token
 * "solved" is valid, "broken-secret" simulates a wrong server secret, anything else fails.
 */
export class FakeCaptcha {
  readonly requests: URLSearchParams[] = [];
  private readonly server: HttpServer = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      this.requests.push(form);
      const token = form.get('response');
      const body =
        token === 'solved'
          ? { success: true, 'error-codes': [] }
          : token === 'broken-secret'
            ? { success: false, 'error-codes': ['invalid-input-secret'] }
            : { success: false, 'error-codes': ['invalid-input-response'] };
      response.writeHead(token === 'provider-down' ? 503 : 200, {
        'Content-Type': 'application/json',
      });
      response.end(JSON.stringify(body));
    });
  });

  get url(): string {
    return `http://127.0.0.1:${String(portOf(this.server))}/siteverify`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }
}
