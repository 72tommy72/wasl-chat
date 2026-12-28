#!/usr/bin/env node
// WebSocket fan-out load: many connected users, some of them sending into their groups over the
// socket; measures connection time, acknowledgement latency, end-to-end delivery latency (send →
// `message.created` on every connected member) and lost deliveries.
//
//   API_URL=http://127.0.0.1:3100 API_PID=<pid> node perf/load/sockets.mjs \
//     --groups 5 --users 1000 --senders 50 --interval 2000 --duration 30 [--json out.json]
//
// --groups N connects the members of the N largest groups, so every message reaches many
// connected members; senders send into one of their groups.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { io } from 'socket.io-client';

import {
  API_URL,
  call,
  conversationsOf,
  loginNumbers,
  loginUsers,
  percentile,
  pick,
  sampleProcess,
} from './common.mjs';

const { values } = parseArgs({
  options: {
    users: { type: 'string', default: '500' },
    groups: { type: 'string', default: '5' },
    senders: { type: 'string', default: '50' },
    interval: { type: 'string', default: '2000' },
    duration: { type: 'string', default: '30' },
    json: { type: 'string' },
  },
});
const USERS = Number(values.users);
const GROUPS = Number(values.groups);
const SENDERS = Number(values.senders);
const INTERVAL_MS = Number(values.interval);
const DURATION_MS = Number(values.duration) * 1000;

// The members of the largest groups (so a message fans out to many connected members), or, with
// --groups 0, the first --users users.
const groupMembers = new Map(); // conversationId → member numbers (perf_u<n>)
async function chooseUsers() {
  if (GROUPS === 0) return loginUsers(2, USERS, 8);
  const [heavy] = await loginNumbers([1]);
  const page = await call('GET', '/conversations?limit=100', heavy.token);
  const largest = page.data
    .filter((c) => c.type === 'GROUP')
    .sort((a, b) => b.memberCount - a.memberCount)
    .slice(0, GROUPS);
  const numbers = new Set();
  for (const group of largest) {
    const detail = await call('GET', `/conversations/${group.id}`, heavy.token);
    const members = detail.members.map((member) => Number(member.user.username.slice(6)));
    groupMembers.set(group.id, new Set(members));
    for (const n of members) numbers.add(n);
  }
  numbers.delete(1);
  return loginNumbers([...numbers].slice(0, USERS), 8);
}
const users = await conversationsOf(await chooseUsers(), 100);

// ─── Connect every user ───────────────────────────────────────────────────────────────────
const connectTimes = [];
const deliveries = new Map(); // content → { sentAt, received: number }
const deliveryLatencies = [];
let unexpected = 0;

async function connect(user) {
  const started = performance.now();
  const socket = io(API_URL, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: user.token },
    reconnection: false,
  });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
  connectTimes.push(performance.now() - started);
  socket.on('message.created', ({ message }) => {
    const entry = deliveries.get(message.content);
    if (entry === undefined) {
      unexpected += message.content?.startsWith('load:') ? 1 : 0;
      return;
    }
    entry.received += 1;
    deliveryLatencies.push(performance.now() - entry.sentAt);
  });
  user.socket = socket;
}
const connectStarted = performance.now();
for (let index = 0; index < users.length; index += 50) {
  await Promise.all(users.slice(index, index + 50).map(connect));
}
const connectSeconds = (performance.now() - connectStarted) / 1000;

// ─── Senders and the members who should receive their messages ─────────────────────────────
const connected = new Set(users.map((user) => user.n));
const groupsOf = (user) =>
  groupMembers.size > 0
    ? [...groupMembers.entries()].filter(([, members]) => members.has(user.n)).map(([id]) => id)
    : user.conversations.filter((c) => c.type === 'GROUP').map((c) => c.id);
const senders = users.filter((user) => groupsOf(user).length > 0).slice(0, SENDERS);
const audience = new Map(); // conversationId → connected members (they all get the message)
for (const sender of senders) {
  sender.group = pick(groupsOf(sender));
  if (!audience.has(sender.group)) {
    const detail = await call('GET', `/conversations/${sender.group}`, sender.token);
    audience.set(
      sender.group,
      detail.members.filter((member) => connected.has(Number(member.user.username.slice(6))))
        .length,
    );
  }
}

console.log(
  `${String(users.length)} sockets connected in ${connectSeconds.toFixed(1)} s; ` +
    `${String(senders.length)} senders into ${String(audience.size)} groups, ` +
    `one message each per ${String(INTERVAL_MS)} ms for ${String(DURATION_MS / 1000)} s`,
);

// ─── Send ─────────────────────────────────────────────────────────────────────────────────
const ackLatencies = [];
let sent = 0;
let failed = 0;
let expected = 0;
const sampler = sampleProcess(
  process.env.API_PID === undefined ? undefined : Number(process.env.API_PID),
);
const deadline = Date.now() + DURATION_MS;

async function sendLoop(sender) {
  // Spread the senders over the interval instead of sending in lock step.
  await new Promise((resolve) => setTimeout(resolve, Math.random() * INTERVAL_MS));
  while (Date.now() < deadline) {
    const content = `load:${randomUUID()}`;
    const started = performance.now();
    deliveries.set(content, { sentAt: started, received: 0 });
    expected += audience.get(sender.group);
    try {
      const ack = await sender.socket.timeout(10_000).emitWithAck('message.send', {
        conversationId: sender.group,
        clientMessageId: randomUUID(),
        content,
      });
      if (ack.ok) {
        sent += 1;
        ackLatencies.push(performance.now() - started);
      } else {
        failed += 1;
        expected -= audience.get(sender.group);
      }
    } catch {
      failed += 1;
      expected -= audience.get(sender.group);
    }
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
  }
}
await Promise.all(senders.map(sendLoop));
// Let the last deliveries arrive.
await new Promise((resolve) => setTimeout(resolve, 3_000));
const usage = sampler.stop();
for (const user of users) user.socket.disconnect();

const received = [...deliveries.values()].reduce((total, entry) => total + entry.received, 0);
const sorted = (list) => [...list].sort((a, b) => a - b);
const stats = (list) => {
  const s = sorted(list);
  return {
    p50: +percentile(s, 50).toFixed(1),
    p95: +percentile(s, 95).toFixed(1),
    p99: +percentile(s, 99).toFixed(1),
    max: +(s.at(-1) ?? 0).toFixed(1),
  };
};
const summary = {
  sockets: users.length,
  connectSeconds: +connectSeconds.toFixed(1),
  connectMs: stats(connectTimes),
  senders: senders.length,
  groups: audience.size,
  messagesSent: sent,
  messagesFailed: failed,
  messagesPerSecond: +(sent / (DURATION_MS / 1000)).toFixed(1),
  ackMs: stats(ackLatencies),
  deliveriesExpected: expected,
  deliveriesReceived: received,
  deliveriesPerSecond: +(received / (DURATION_MS / 1000)).toFixed(0),
  lost: expected - received,
  unexpected,
  deliveryMs: stats(deliveryLatencies),
  api: usage,
};
console.log(JSON.stringify(summary, null, 2));
if (values.json !== undefined) writeFileSync(values.json, JSON.stringify(summary, null, 2));
process.exit(0);
