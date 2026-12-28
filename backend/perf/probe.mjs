#!/usr/bin/env node
// Latency probe for the hot read and write paths, against an API seeded with perf/seed.sh.
// Requests run one at a time (no concurrency): this measures the cost of each operation, not
// throughput (see perf/load for that).
//
//   API_URL=http://127.0.0.1:3000 node perf/probe.mjs [--runs 30] [--json out.json]
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { runs: { type: 'string', default: '30' }, json: { type: 'string' } },
});
const RUNS = Number(values.runs);
const API = `${process.env.API_URL ?? 'http://127.0.0.1:3000'}/api/v1`;
const PASSWORD = 'perf-password-123';

async function call(method, path, token, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status >= 400) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return text === '' ? undefined : JSON.parse(text);
}

async function login(username) {
  const body = await call('POST', '/auth/login', undefined, {
    email: `${username}@example.test`,
    password: PASSWORD,
  });
  return { token: body.tokens.accessToken, id: body.user.id };
}

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const results = [];
async function measure(name, run, runs = RUNS) {
  await run(); // warm-up (plans, caches)
  const times = [];
  for (let index = 0; index < runs; index++) {
    const started = performance.now();
    await run(index);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  const row = {
    name,
    runs,
    p50: +percentile(times, 50).toFixed(1),
    p95: +percentile(times, 95).toFixed(1),
    max: +times.at(-1).toFixed(1),
  };
  results.push(row);
  console.log(
    `${name.padEnd(58)} p50 ${String(row.p50).padStart(7)} ms  p95 ${String(row.p95).padStart(7)} ms`,
  );
}

const heavy = await login('perf_u1');
const regular = await login('perf_u777');

const firstPage = await call('GET', '/conversations?limit=50', heavy.token);
const biggestGroup = firstPage.data.find((c) => c.type === 'GROUP') ?? firstPage.data[0];
const groupId = biggestGroup.id;
const latest = await call('GET', `/conversations/${groupId}/messages?limit=50`, heavy.token);
const someMessage = latest.data.at(-1);
const state = await call('GET', '/sync/state', heavy.token);
const contacts = (await call('GET', `/conversations/${groupId}`, heavy.token)).members
  .map((member) => member.user?.id ?? member.userId)
  .filter((id) => id !== heavy.id)
  .slice(0, 100);
const dayAgo = Buffer.from(
  JSON.stringify({
    t: new Date(Date.now() - 86_400_000).toISOString(),
    i: '00000000-0000-0000-0000-000000000000',
  }),
).toString('base64url');

console.log(
  `heavy user: ${state.conversations.length} conversations; group ${groupId} has ${biggestGroup.memberCount ?? '?'} members\n`,
);

await measure('GET /conversations (heavy, first page of 50)', () =>
  call('GET', '/conversations?limit=50', heavy.token),
);
await measure(
  'GET /conversations (heavy, pages 2–5: 4 requests)',
  async () => {
    let cursor = firstPage.page?.nextCursor ?? firstPage.nextCursor;
    for (let page = 0; page < 4 && cursor; page++) {
      const next = await call('GET', `/conversations?limit=50&cursor=${cursor}`, heavy.token);
      cursor = next.page?.nextCursor ?? next.nextCursor;
    }
  },
  10,
);
await measure('GET /conversations (regular user)', () =>
  call('GET', '/conversations?limit=50', regular.token),
);
await measure('GET /conversations/:id (group with members)', () =>
  call('GET', `/conversations/${groupId}`, heavy.token),
);
await measure('GET /conversations/:id/messages (latest 50)', () =>
  call('GET', `/conversations/${groupId}/messages?limit=50`, heavy.token),
);
await measure('GET /conversations/:id/messages (older page)', () =>
  call(
    'GET',
    `/conversations/${groupId}/messages?limit=50&cursor=${latest.page?.nextCursor ?? latest.nextCursor}`,
    heavy.token,
  ),
);
await measure('POST /conversations/:id/messages (group send)', () =>
  call('POST', `/conversations/${groupId}/messages`, heavy.token, {
    clientMessageId: randomUUID(),
    content: 'probe message about the deploy',
  }),
);
await measure('POST /conversations/:id/read', () =>
  call('POST', `/conversations/${groupId}/read`, heavy.token, { seq: 1_000_000 }),
);
await measure('GET /messages/:id/receipts (group)', () =>
  call('GET', `/conversations/${groupId}/messages/${someMessage.id}/receipts`, heavy.token),
);
await measure('GET /sync/state (heavy)', () => call('GET', '/sync/state', heavy.token));
await measure('GET /sync/changes (heavy, since a day ago)', () =>
  call('GET', `/sync/changes?since=${dayAgo}&limit=200`, heavy.token),
);
await measure('GET /search/messages?q=deploy (heavy, common word)', () =>
  call('GET', '/search/messages?q=deploy&limit=20', heavy.token),
);
await measure('GET /search/messages?q=probe message (heavy, phrase)', () =>
  call('GET', `/search/messages?q=${encodeURIComponent('probe message')}&limit=20`, heavy.token),
);
await measure('GET /search/messages?q=zzqx (heavy, no match)', () =>
  call('GET', '/search/messages?q=zzqx&limit=20', heavy.token),
);
await measure('GET /search/messages?q=deploy (regular user)', () =>
  call('GET', '/search/messages?q=deploy&limit=20', regular.token),
);
await measure('GET /search/users?q=perf_u12', () =>
  call('GET', '/search/users?q=perf_u12', heavy.token),
);
await measure('GET /search/conversations?q=group 4', () =>
  call('GET', `/search/conversations?q=${encodeURIComponent('group 4')}`, heavy.token),
);
await measure('GET /notifications (heavy)', () =>
  call('GET', '/notifications?limit=50', heavy.token),
);
await measure('GET /notifications/unread-count (heavy)', () =>
  call('GET', '/notifications/unread-count', heavy.token),
);
await measure('GET /users/:id (contact)', () => call('GET', `/users/${contacts[0]}`, heavy.token));

console.log(
  `\n${String(results.length)} operations, ${String(RUNS)} runs each (after one warm-up)`,
);
if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(results, null, 2));
