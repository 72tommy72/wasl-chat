// Runs the whole project for local development:
//
//   node start.mjs              database, API, demo accounts and web app
//   node start.mjs --no-docker  you run PostgreSQL and Redis yourself (set them in backend/.env)
//   node start.mjs --no-seed    without the demo accounts
//
// Ctrl+C stops the API and the web app. The database containers keep running
// (stop them with: cd backend && npm run infra:down).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const backend = join(root, 'backend');
const frontend = join(root, 'frontend');
const flags = new Set(process.argv.slice(2));
const windows = process.platform === 'win32';
const WEB = 'http://localhost:3001';
const servers = [];
let stopping = false;

const step = (text) => console.log(`\n▶ ${text}`);

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of servers) {
    if (child.exitCode !== null) continue;
    // The servers run under a shell: end the whole process tree.
    if (windows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }
  process.exitCode = code;
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

function fail(message) {
  console.error(`\n✖ ${message}`);
  stop(1);
  process.exit(1);
}

function run(command, cwd, hint) {
  const result = spawnSync(command, { cwd, shell: true, stdio: 'inherit' });
  if (result.status !== 0) fail(hint ?? `"${command}" failed.`);
}

function serve(name, command, cwd) {
  // No keyboard input: a background process group that reads the terminal would be suspended.
  const child = spawn(command, { cwd, shell: true, stdio: ['ignore', 'inherit', 'inherit'], detached: !windows });
  servers.push(child);
  child.on('exit', (code) => {
    if (!stopping) fail(`The ${name} stopped (exit code ${code}). See the messages above.`);
  });
}

const portBusy = (port) =>
  new Promise((resolve) => {
    const socket = createConnection({ port, host: 'localhost' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

async function waitFor(url, seconds) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && !stopping) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(3000) })).ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return false;
}

/** Reads, completes and rewrites backend/.env without touching your other settings. */
function prepareEnv() {
  const file = join(backend, '.env');
  const created = !existsSync(file);
  if (created) copyFileSync(join(backend, '.env.example'), file);
  let text = readFileSync(file, 'utf8');
  const get = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1]?.trim() ?? '';
  const set = (key, value) => {
    const line = new RegExp(`^${key}=.*$`, 'm');
    text = line.test(text) ? text.replace(line, () => `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
    console.log(`  backend/.env: set ${key}`);
  };
  const secret = get('JWT_ACCESS_SECRET');
  if (!secret || secret.startsWith('change-me')) set('JWT_ACCESS_SECRET', randomBytes(64).toString('base64url'));
  const origins = get('CORS_ORIGINS').split(',').map((o) => o.trim()).filter(Boolean);
  if (!origins.includes(WEB)) set('CORS_ORIGINS', [...origins, WEB].join(','));
  const webUrl = get('WEB_APP_URL');
  if (!webUrl || webUrl === 'http://localhost:5173') set('WEB_APP_URL', WEB);
  writeFileSync(file, text);
  if (created) console.log('  created backend/.env');

  const web = join(frontend, '.env.local');
  if (!existsSync(web)) copyFileSync(join(frontend, '.env.example'), web);
  return Number(get('PORT') || 3000);
}

step('Checking requirements');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 11)) {
  fail(`Node.js 24.11 or newer is required; this is ${process.versions.node}. Download it from https://nodejs.org`);
}
if (!flags.has('--no-docker') && spawnSync('docker info', { shell: true, stdio: 'ignore' }).status !== 0) {
  fail('Docker is not running. Start Docker Desktop and try again (or use --no-docker).');
}

step('Settings');
const port = prepareEnv();
const api = `http://localhost:${port}`;
if (port !== 3000) {
  console.log(`  The API uses port ${port}: set NEXT_PUBLIC_API_URL=${api} in frontend/.env.local`);
}
for (const [name, busy] of [['API', port], ['web app', 3001]]) {
  if (await portBusy(busy)) fail(`Port ${busy} (${name}) is already in use. Close the program using it.`);
}

for (const [name, dir] of [['backend', backend], ['frontend', frontend]]) {
  // npm writes this file only after a successful install.
  if (existsSync(join(dir, 'node_modules', '.package-lock.json'))) continue;
  step(`Installing ${name} packages (first run only)`);
  run('npm install', dir, `Installing the ${name} packages failed. Check your internet connection.`);
}

if (!flags.has('--no-docker')) {
  step('Starting PostgreSQL and Redis');
  run('docker compose up -d --wait postgres redis', backend, 'Docker could not start the database. Are ports 5432 and 6379 free?');
}

step('Updating the database');
run('npm run db:migrate:deploy', backend);

step('Starting the API (verification and reset emails are printed here)');
serve('API', 'npm run start:dev', backend);
if (!(await waitFor(`${api}/health/ready`, 240))) {
  if (stopping) process.exit();
  fail('The API did not become ready in time.');
}

if (!flags.has('--no-seed')) {
  step('Demo accounts');
  if (spawnSync('node scripts/seed-demo.mjs', { cwd: backend, shell: true, stdio: 'inherit' }).status !== 0) {
    console.warn('  The demo data was not completed; the app still works.');
  }
}

step('Starting the web app');
serve('web app', 'npm run dev', frontend);
if (await waitFor(WEB, 180)) {
  console.log(`
────────────────────────────────────────────
  Wasl      ${WEB}
  API docs  ${api}/docs
  Sign in   mona@wasl.test / WaslDemo2026!
  Stop      Ctrl+C
────────────────────────────────────────────`);
}
