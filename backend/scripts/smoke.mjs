#!/usr/bin/env node
/**
 * Smoke test of a running deployment (docs/deployment.md), from the outside: health, sign-in,
 * a conversation, an image upload (sharp works in the image), a message delivered over
 * Socket.IO, the signed download (storage is writable), and the metrics endpoint.
 *
 *   API_URL=http://127.0.0.1:3000 DATABASE_URL=postgresql://… [METRICS_TOKEN=…] npm run smoke
 *
 * For CI and staging. It creates two users named `smoke…`; DATABASE_URL is used for one
 * statement only, marking their emails as verified (no mailbox is read).
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import sharp from 'sharp';
import { io } from 'socket.io-client';

const API_URL = process.env.API_URL ?? 'http://127.0.0.1:3000';
const API = `${API_URL}/api/v1`;
const { DATABASE_URL, METRICS_TOKEN } = process.env;
const PASSWORD = `smoke-${randomUUID()}`;
const TIMEOUT_MS = 10_000;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function call(method, path, { token, json, form } = {}) {
  const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: json === undefined ? form : JSON.stringify(json),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const type = res.headers.get('content-type') ?? '';
  const body = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, type, body };
}

async function expectStatus(expected, method, path, options) {
  const res = await call(method, path, options);
  check(
    res.status === expected,
    `${method} ${path}: expected ${expected}, got ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`,
  );
  return res.body;
}

async function newUser(db, name) {
  const handle = `smoke${name}${randomUUID().slice(0, 8)}`;
  const email = `${handle}@smoke.test`;
  await expectStatus(202, 'POST', '/auth/register', {
    json: { email, username: handle, displayName: `Smoke ${name}`, password: PASSWORD },
  });
  const verified = await db.query(
    'UPDATE users SET email_verified_at = now() WHERE email = $1 AND email_verified_at IS NULL',
    [email],
  );
  check(verified.rowCount === 1, `could not verify ${email}`);
  const login = await expectStatus(200, 'POST', '/auth/login', {
    json: { email, password: PASSWORD },
  });
  return { id: login.user.id, token: login.tokens.accessToken };
}

function connect(token) {
  return new Promise((resolve, reject) => {
    const socket = io(API_URL, {
      transports: ['websocket'],
      auth: { token },
      reconnection: false,
      timeout: TIMEOUT_MS,
    });
    socket.once('connect', () => {
      resolve(socket);
    });
    socket.once('connect_error', reject);
  });
}

function nextEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no ${event} within ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function step(name, run) {
  const started = Date.now();
  const result = await run();
  process.stdout.write(`ok  ${name} (${Date.now() - started} ms)\n`);
  return result;
}

async function main() {
  check(DATABASE_URL !== undefined, 'DATABASE_URL is required (to verify the test users)');
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  let socket;
  try {
    await step('readiness', async () => {
      const ready = await expectStatus(200, 'GET', `${API_URL}/health/ready`);
      check(ready.status === 'up', `readiness is ${JSON.stringify(ready)}`);
    });
    await step('routes need a token', () => expectStatus(401, 'GET', '/conversations'));

    const [alice, bob] = await step('register, verify, sign in', () =>
      Promise.all([newUser(db, 'a'), newUser(db, 'b')]),
    );
    socket = await step('socket connects', () => connect(bob.token));
    const conversation = await step('direct conversation', () =>
      expectStatus(201, 'POST', '/conversations', {
        token: alice.token,
        json: { type: 'DIRECT', userId: bob.id },
      }),
    );

    const attachment = await step('image upload (sharp)', async () => {
      const png = await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: 30, g: 120, b: 200 } },
      })
        .png()
        .toBuffer();
      const form = new FormData();
      form.append('file', new Blob([png], { type: 'image/png' }), 'smoke.png');
      const uploaded = await expectStatus(
        201,
        'POST',
        `/conversations/${conversation.id}/attachments`,
        { token: alice.token, form },
      );
      check(uploaded.width === 64 && uploaded.height === 48, 'image dimensions not detected');
      return uploaded;
    });

    const delivered = await step('message delivered over Socket.IO', async () => {
      const received = nextEvent(socket, 'message.created');
      const sent = await expectStatus(201, 'POST', `/conversations/${conversation.id}/messages`, {
        token: alice.token,
        json: { clientMessageId: randomUUID(), content: 'smoke', attachmentIds: [attachment.id] },
      });
      const { message } = await received;
      check(message.id === sent.id, 'pushed message differs from the sent one');
      return message;
    });

    await step('signed download', async () => {
      const url = new URL(delivered.attachments[0].url, API_URL).toString();
      const file = await call('GET', url);
      check(file.status === 200, `download answered ${file.status}`);
      const meta = await sharp(file.body).metadata();
      check(meta.width === 64, 'downloaded file is not the uploaded image');
    });

    if (METRICS_TOKEN === undefined || METRICS_TOKEN === '') {
      process.stdout.write('--  metrics (METRICS_TOKEN not set, skipped)\n');
    } else {
      await step('metrics', async () => {
        await expectStatus(401, 'GET', `${API_URL}/metrics`);
        const res = await call('GET', `${API_URL}/metrics`, { token: METRICS_TOKEN });
        check(res.status === 200, `metrics answered ${res.status}`);
        const text = res.body.toString('utf8');
        check(/^chat_messages_created_total [1-9]/m.test(text), 'message counter not exported');
        check(/^chat_redis_up 1$/m.test(text), 'Redis not reported up');
      });
    }
    process.stdout.write('smoke test passed\n');
  } finally {
    socket?.disconnect();
    await db.end();
  }
}

main().catch((error) => {
  console.error(`smoke test failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
