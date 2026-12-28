// Shared helpers for the load scripts (perf/load/*.mjs). Development and staging only: they sign
// in as the synthetic users created by perf/seed.sh.
import { readFileSync } from 'node:fs';

export const API_URL = process.env.API_URL ?? 'http://127.0.0.1:3000';
export const API = `${API_URL}/api/v1`;
export const PASSWORD = 'perf-password-123';

export async function call(method, path, token, body) {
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

/** Signs in perf_u<first> … perf_u<first+count-1>, a few at a time (Argon2 is deliberately slow). */
export async function loginUsers(first, count, parallel = 4) {
  return loginNumbers(
    Array.from({ length: count }, (_, index) => first + index),
    parallel,
  );
}

/** Signs in the given perf_u<n> users. */
export async function loginNumbers(numbers, parallel = 4) {
  const users = [];
  const queue = [...numbers];
  async function worker() {
    while (queue.length > 0) {
      const n = queue.shift();
      const body = await call('POST', '/auth/login', undefined, {
        email: `perf_u${n}@example.test`,
        password: PASSWORD,
      });
      users.push({ n, id: body.user.id, token: body.tokens.accessToken });
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker));
  return users.sort((a, b) => a.n - b.n);
}

/** First page of each user's conversations (ids, types, member counts). */
export async function conversationsOf(users, limit = 50) {
  for (const user of users) {
    const page = await call('GET', `/conversations?limit=${String(limit)}`, user.token);
    user.conversations = page.data.map((c) => ({
      id: c.id,
      type: c.type,
      memberCount: c.memberCount,
      lastSeq: c.lastSeq,
    }));
  }
  return users;
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Idle and total CPU time of the whole machine, from /proc/stat (Linux). */
function machineCpu() {
  const [, ...fields] = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/);
  const values = fields.map(Number);
  const idle = values[3] + values[4]; // idle + iowait
  return { idle, total: values.reduce((a, b) => a + b, 0) };
}

/**
 * Samples CPU and memory of a process from /proc (Linux), once a second, so a run reports what
 * the API cost, not just how fast it answered.
 */
export function sampleProcess(pid) {
  if (pid === undefined) return { stop: () => undefined };
  const machineStart = machineCpu();
  const ticksPerSecond = 100;
  const read = () => {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
      .split(') ')[1]
      .split(' ');
    const cpuTicks = Number(stat[11]) + Number(stat[12]); // utime + stime
    const rssPages = Number(stat[21]);
    return { cpuTicks, rssMb: (rssPages * 4096) / 1024 / 1024, at: Date.now() };
  };
  const samples = [read()];
  const timer = setInterval(() => samples.push(read()), 1000);
  return {
    stop() {
      clearInterval(timer);
      samples.push(read());
      const first = samples[0];
      const last = samples.at(-1);
      const seconds = (last.at - first.at) / 1000;
      const machineEnd = machineCpu();
      const busy =
        1 - (machineEnd.idle - machineStart.idle) / (machineEnd.total - machineStart.total);
      return {
        // 100 % = one core; the API's JavaScript runs on one thread.
        cpuPercent: +(((last.cpuTicks - first.cpuTicks) / ticksPerSecond / seconds) * 100).toFixed(
          0,
        ),
        peakRssMb: +Math.max(...samples.map((s) => s.rssMb)).toFixed(0),
        // Whole machine (API, PostgreSQL, Redis and the load generator share it).
        machineBusyPercent: +(busy * 100).toFixed(0),
      };
    },
  };
}
