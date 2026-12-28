#!/usr/bin/env node
// HTTP load scenarios with autocannon, against an API seeded with perf/seed.sh and started with
// RATE_LIMIT_ENABLED=false (the limits would otherwise throttle the synthetic users, which is
// their job, not what is measured here).
//
//   API_URL=http://127.0.0.1:3100 API_PID=<pid> node perf/load/http.mjs \
//     --scenario mixed --connections 50 --duration 30 --users 200 [--json out.json]
//
// Scenarios: read, list, send, hot, mixed, login.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import autocannon from 'autocannon';

import { API_URL, conversationsOf, loginUsers, pick, sampleProcess } from './common.mjs';

const { values } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'mixed' },
    connections: { type: 'string', default: '50' },
    duration: { type: 'string', default: '30' },
    users: { type: 'string', default: '200' },
    json: { type: 'string' },
  },
});
const connections = Number(values.connections);
const duration = Number(values.duration);

const users = await conversationsOf(await loginUsers(2, Number(values.users)));
const withGroups = users.filter((u) => u.conversations.some((c) => c.type === 'GROUP'));
const withDirects = users.filter((u) => u.conversations.some((c) => c.type === 'DIRECT'));
// The hot conversation: one group that many of the signed-in users are members of.
const groupMembers = new Map();
for (const user of withGroups) {
  for (const c of user.conversations.filter((x) => x.type === 'GROUP')) {
    groupMembers.set(c.id, [...(groupMembers.get(c.id) ?? []), user]);
  }
}
const [hotGroup, hotMembers] = [...groupMembers.entries()].sort(
  (a, b) => b[1].length - a[1].length,
)[0];

const json = (body) => JSON.stringify(body);
const auth = (user) => ({
  authorization: `Bearer ${user.token}`,
  'content-type': 'application/json',
});

const read = (req) => {
  const user = pick(users);
  const conversation = pick(user.conversations);
  return {
    ...req,
    method: 'GET',
    path: `/api/v1/conversations/${conversation.id}/messages?limit=50`,
    headers: auth(user),
  };
};
const list = (req) => {
  const user = pick(users);
  return { ...req, method: 'GET', path: '/api/v1/conversations?limit=20', headers: auth(user) };
};
const send = (req) => {
  const user = pick(withDirects);
  const conversation = pick(user.conversations.filter((c) => c.type === 'DIRECT'));
  return {
    ...req,
    method: 'POST',
    path: `/api/v1/conversations/${conversation.id}/messages`,
    headers: auth(user),
    body: json({ clientMessageId: randomUUID(), content: 'load test message about the deploy' }),
  };
};
const hot = (req) => {
  const user = pick(hotMembers);
  return {
    ...req,
    method: 'POST',
    path: `/api/v1/conversations/${hotGroup}/messages`,
    headers: auth(user),
    body: json({ clientMessageId: randomUUID(), content: 'hot group message' }),
  };
};
const markRead = (req) => {
  const user = pick(users);
  const conversation = pick(user.conversations);
  return {
    ...req,
    method: 'POST',
    path: `/api/v1/conversations/${conversation.id}/read`,
    headers: auth(user),
    body: json({ seq: 1_000_000 }),
  };
};
const mixed = (req) => {
  const roll = Math.random();
  if (roll < 0.6) return read(req);
  if (roll < 0.75) return list(req);
  if (roll < 0.9) return send(req);
  return markRead(req);
};
const login = (req) => ({
  ...req,
  method: 'POST',
  path: '/api/v1/auth/login',
  headers: { 'content-type': 'application/json' },
  body: json({
    email: `perf_u${String(2 + Math.floor(Math.random() * 1000))}@example.test`,
    password: 'perf-password-123',
  }),
});

const scenarios = { read, list, send, hot, mixed, login };
const setupRequest = scenarios[values.scenario];
if (setupRequest === undefined) throw new Error(`unknown scenario ${values.scenario}`);

console.log(
  `${values.scenario}: ${String(connections)} connections, ${String(duration)} s, ${String(users.length)} users` +
    (values.scenario === 'hot' ? `, hot group with ${String(hotMembers.length)} senders` : ''),
);
const sampler = sampleProcess(
  process.env.API_PID === undefined ? undefined : Number(process.env.API_PID),
);
const result = await autocannon({
  url: API_URL,
  connections,
  duration,
  requests: [{ setupRequest }],
});
const usage = sampler.stop();

const summary = {
  scenario: values.scenario,
  connections,
  durationSeconds: duration,
  requestsPerSecond: Math.round(result.requests.average),
  totalRequests: result.requests.total,
  latencyMs: {
    p50: result.latency.p50,
    p90: result.latency.p90,
    p99: result.latency.p99,
    max: result.latency.max,
  },
  non2xx: result.non2xx,
  errors: result.errors,
  timeouts: result.timeouts,
  statusCodes: Object.fromEntries(
    Object.entries(result.statusCodeStats).map(([code, s]) => [code, s.count]),
  ),
  api: usage,
};
console.log(JSON.stringify(summary, null, 2));
if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(summary, null, 2));
