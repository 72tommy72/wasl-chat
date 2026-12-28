/* eslint-disable no-console -- printing progress is part of the job */
// Demo accounts and conversations for local development.
//
//   node scripts/seed-demo.mjs        (the API must be running, with the database migrated)
//
// Everything goes through the public API. The database is touched directly only for what has no
// route: marking the demo emails as verified and making the admin account an admin.
// Running it again is safe: it stops if the demo conversations already exist.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const envFile = join(here, '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to create demo accounts with a known password in production.');
  process.exit(1);
}

const API = process.env.SEED_API_URL ?? `http://localhost:${process.env.PORT || 3000}/api/v1`;
const PASSWORD = 'WaslDemo2026!';

const PEOPLE = {
  mona: ['Mona Adel', 'Product designer · Cairo'],
  omar: ['Omar Khaled', 'Platform engineer'],
  sara: ['Sara Hassan', 'Data systems & pipelines'],
  youssef: ['Youssef Ali', 'DevOps lead'],
  karim: ['Karim Nabil', 'API & security'],
  rania: ['Rania Ezz', 'Mobile developer ✨'],
  tariq: ['Tariq Fahad', 'Frontend developer'],
  promo: ['Promo Deals', 'Offers every day'],
  admin: ['Wasl Admin', 'Moderation account'],
};
const usernameOf = (key) => ({ admin: 'wasl_admin', promo: 'promo_deals' })[key] ?? key;
const emailOf = (key) => `${key}@wasl.test`;
const tokens = {};
const ids = {};

async function call(who, method, path, body) {
  const form = body instanceof FormData;
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}),
      ...(body && !form ? { 'content-type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  if (response.status === 429) {
    const wait = Number(response.headers.get('retry-after') ?? 10);
    if (wait > 90) {
      throw new Error(`Rate limited on ${path}. Try again in ${Math.ceil(wait / 60)} minutes.`);
    }
    console.log(`  rate limit: waiting ${wait}s`);
    await new Promise((resolve) => setTimeout(resolve, wait * 1000 + 500));
    return call(who, method, path, body);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

/** Extras are nice to have: report a failure and carry on. */
async function optional(label, task) {
  try {
    return await task();
  } catch (error) {
    console.warn(`  skipped ${label}: ${error.message}`);
    return null;
  }
}

// ─── Files ───────────────────────────────────────────────────────────────────────
const sources = JSON.parse(await readFile(join(here, 'demo-assets', 'sources.json'), 'utf8'));
let downloaded = 0;
let bundled = 0;

/** The photo used in the design; the bundled copy when it cannot be downloaded. */
async function photo(name) {
  try {
    const response = await fetch(sources[name], { signal: AbortSignal.timeout(8000) });
    const type = response.headers.get('content-type')?.split(';')[0] ?? '';
    if (response.ok && ['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength <= 5 * 1024 * 1024) {
        downloaded += 1;
        return new File([bytes], `${name}.${type.slice(6)}`, { type });
      }
    }
  } catch {
    /* offline, or the link expired */
  }
  bundled += 1;
  const bytes = await readFile(join(here, 'demo-assets', `${name}.jpg`));
  return new File([bytes], `${name}.jpg`, { type: 'image/jpeg' });
}

function pdf(title) {
  const stream = `BT /F1 20 Tf 60 760 Td (${title}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new File([out], `${title.replaceAll(' ', '-')}.pdf`, { type: 'application/pdf' });
}

/** A short two-note chime standing in for a voice message. */
function voice(seconds = 4) {
  const rate = 8000;
  const samples = rate * seconds;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const t = i / rate;
    const note = Math.floor(t * 2) % 2 === 0 ? 440 : 554;
    const fade = Math.abs(Math.sin(Math.PI * 2 * t));
    buffer.writeInt16LE(Math.round(Math.sin(2 * Math.PI * note * t) * fade * 6000), 44 + i * 2);
  }
  return new File([buffer], 'voice-message.wav', { type: 'audio/wav' });
}

const formWith = (file) => {
  const form = new FormData();
  form.append('file', file);
  return form;
};

// ─── Accounts ────────────────────────────────────────────────────────────────────
async function accounts() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing (backend/.env).');
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const emails = Object.keys(PEOPLE).map(emailOf);
    const existing = await db.query('SELECT email FROM users WHERE email = ANY($1)', [emails]);
    const known = new Set(existing.rows.map((row) => row.email));
    for (const [key, [displayName]] of Object.entries(PEOPLE)) {
      if (known.has(emailOf(key))) continue;
      await call(null, 'POST', '/auth/register', {
        email: emailOf(key),
        username: usernameOf(key),
        displayName,
        password: PASSWORD,
      });
      console.log(`  created ${emailOf(key)}`);
    }
    await db.query(
      'UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE email = ANY($1)',
      [emails],
    );
    await db.query("UPDATE users SET role = 'ADMIN' WHERE email = $1", [emailOf('admin')]);
    // Checked here so that a second run signs nobody in (sign-ins are rate limited).
    const seeded = await db.query(
      `SELECT 1 FROM conversations c JOIN users u ON u.id = c.created_by_id
        WHERE c.title = 'Backend Team' AND u.email = $1 LIMIT 1`,
      [emailOf('mona')],
    );
    if (seeded.rowCount > 0) return false;
  } finally {
    await db.end();
  }
  for (const key of Object.keys(PEOPLE)) {
    const result = await call(null, 'POST', '/auth/login', {
      email: emailOf(key),
      password: PASSWORD,
      deviceName: 'Demo seed script',
    });
    tokens[key] = result.tokens.accessToken;
    ids[key] = result.user.id;
  }
  return true;
}

// ─── Conversations ───────────────────────────────────────────────────────────────
const direct = async (a, b) =>
  (await call(a, 'POST', '/conversations', { type: 'DIRECT', userId: ids[b] })).id;

const group = async (owner, title, description, members) =>
  (
    await call(owner, 'POST', '/conversations', {
      type: 'GROUP',
      title,
      description,
      memberIds: members.map((m) => ids[m]),
    })
  ).id;

const say = (who, chat, content, extra = {}) =>
  call(who, 'POST', `/conversations/${chat}/messages`, {
    clientMessageId: randomUUID(),
    ...(content ? { content } : {}),
    ...extra,
  });

async function share(who, chat, file, content) {
  const sent = await optional(`attachment ${file.name}`, async () => {
    const attachment = await call(
      who,
      'POST',
      `/conversations/${chat}/attachments`,
      formWith(file),
    );
    return say(who, chat, content, { attachmentIds: [attachment.id] });
  });
  return sent;
}

const react = (who, m, emoji) =>
  call(who, 'POST', `/conversations/${m.conversationId}/messages/${m.id}/reactions`, { emoji });

const read = (who, m) =>
  call(who, 'POST', `/conversations/${m.conversationId}/read`, { seq: m.seq });

async function conversations() {
  // Sent oldest first, so the chat list ends up in the order of the design.
  const karim = await direct('karim', 'mona');
  await say('mona', karim, 'Did the security review finish?');
  await read('karim', await say('karim', karim, 'Almost. Let’s review tomorrow.'));

  const rania = await direct('mona', 'rania');
  await say('rania', rania, 'I pushed the mobile fixes.');
  await read('rania', await say('mona', rania, 'Thanks for the help 🙏'));

  const tariq = await direct('tariq', 'mona');
  await say('mona', tariq, 'Can you send the new navigation?');
  await read('mona', await say('tariq', tariq, 'Sure, one second.'));
  await share('tariq', tariq, await photo('dashboard'), 'Navigation and rail layout');

  const design = await group('sara', 'Design Review', 'Shared UI reviews and design tokens.', [
    'mona',
    'rania',
    'tariq',
  ]);
  await say('sara', design, 'Uploaded the new design tokens and layout grids.');
  const spec = await share('sara', design, await photo('dashboard'), 'Latest desktop layout');
  if (spec) await react('mona', spec, '❤️');
  await say('rania', design, 'Love the spacing and contrast!');
  await share('sara', design, voice(), undefined);
  await call('mona', 'PUT', `/conversations/${design}/draft`, {
    content: 'Need updated components for the settings screens',
  });

  const sara = await direct('sara', 'mona');
  await say('mona', sara, 'The release notes are almost ready.');
  await read('mona', await say('sara', sara, 'Great, can you send them today?'));
  await call('mona', 'PUT', `/conversations/${sara}/draft`, {
    content: 'I’ll send the file tonight',
  });

  const family = await group('youssef', 'Family 🏠', 'Photos and plans.', ['mona', 'karim']);
  await say('karim', family, 'Dinner on Friday?');
  await share('youssef', family, await photo('sunset'), 'Throwback to the beach 🌅');
  await call('mona', 'PUT', `/conversations/${family}/mute`, { until: '9999-12-31T23:59:59.000Z' });

  const youssef = await direct('youssef', 'mona');
  await say('youssef', youssef, 'Hey! Are we still on for tonight?');
  await say('mona', youssef, 'Yes 🙌 8 pm at the usual place');
  await share('youssef', youssef, await photo('cafe'), undefined);
  const charger = await say('youssef', youssef, 'Can you bring the charger?');
  const sure = await say('mona', youssef, 'Sure thing, grabbed it already', {
    replyToId: charger.id,
  });
  await react('youssef', sure, '❤️');
  const soon = await say('mona', youssef, 'See you in a bit');
  await call('mona', 'PATCH', `/conversations/${youssef}/messages/${soon.id}`, {
    content: 'See you in a bit 👋',
  });
  await read('youssef', soon);
  await read('mona', await say('youssef', youssef, 'Sounds good, see you at 8 🙌'));

  const team = await group('mona', 'Backend Team', 'Daily standups, PRs and releases', [
    'omar',
    'sara',
    'youssef',
    'karim',
    'rania',
    'tariq',
  ]);
  await call('mona', 'PATCH', `/conversations/${team}/members/${ids.omar}`, { role: 'ADMIN' });
  const deploy = await say(
    'omar',
    team,
    'Team, we need all hands on deck for deployment today. @mona please verify the database migrations.',
  );
  await react('youssef', deploy, '👍');
  await react('sara', deploy, '👍');
  await react('karim', deploy, '🔥');
  const indexes = await say(
    'sara',
    team,
    'Migrated the database indexes on staging. Latency dropped by 42%. Let me know if tests pass.',
  );
  for (const [who, text] of [
    ['omar', 'Running the suite now.'],
    ['youssef', 'Green on my side 🎉'],
    ['mona', 'Great work!'],
  ]) {
    await say(who, team, text, { threadRootId: indexes.id });
  }
  await share('youssef', team, pdf('API spec'), 'Updated API spec');
  const wrong = await say('omar', team, 'Pasted this in the wrong channel');
  await call('omar', 'DELETE', `/conversations/${team}/messages/${wrong.id}`);
  const checking = await say('mona', team, 'Checking migrations now, everything looks green.');
  for (const who of ['omar', 'sara', 'youssef', 'karim', 'rania', 'tariq'])
    await read(who, checking);
  await call('mona', 'POST', `/conversations/${team}/messages/${deploy.id}/pin`);
  await call('mona', 'POST', `/conversations/${team}/messages/${indexes.id}/pin`);
  await say('karim', team, 'The deployment is scheduled for 10 PM UTC.');
  await say('omar', team, '@mona can you review the PR before 5?');

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(10, 0, 0, 0);
  await call('mona', 'POST', `/conversations/${team}/scheduled-messages`, {
    content: 'Reminder: release retro at 11.',
    scheduledFor: tomorrow.toISOString(),
  });

  // A reported and blocked contact: fills the moderation queue and the blocked list.
  await optional('report and block', async () => {
    const promo = await direct('promo', 'mona');
    const spam = await say('promo', promo, 'You won a free phone! Reply now to claim it.');
    await call('mona', 'POST', '/reports', {
      messageId: spam.id,
      category: 'SPAM',
      details: 'Unsolicited prize message.',
      block: true,
    });
  });
}

// ─── Highlights ─────────────────────────────────────────────────────────────────
/**
 * A few stories and one starred message, so the newest features are not empty the first time
 * the app opens. Safe to run again: it adds only what is missing.
 */
async function highlights() {
  for (const key of ['mona', 'sara', 'youssef']) {
    if (tokens[key]) continue;
    const result = await optional(`sign-in of ${key}`, () =>
      call(null, 'POST', '/auth/login', {
        email: emailOf(key),
        password: PASSWORD,
        deviceName: 'Demo seed script',
      }),
    );
    if (result) {
      tokens[key] = result.tokens.accessToken;
      ids[key] = result.user.id;
    }
  }
  if (!tokens.mona) return;

  const feed = await optional('stories', () => call('mona', 'GET', '/stories'));
  if (Array.isArray(feed) && feed.length === 0) {
    await optional('story of sara', () =>
      call('sara', 'POST', '/stories/text', {
        text: 'Design review at 6 today. Bring the new tokens.',
      }),
    );
    await optional('story of mona', () =>
      call('mona', 'POST', '/stories/text', { text: 'Deployment tonight. Wish us luck.' }),
    );
    await optional('story of youssef', async () => {
      const form = formWith(await photo('sunset'));
      form.append('caption', 'Golden hour from the office window');
      return call('youssef', 'POST', '/stories/photo', form);
    });
  }

  const starred = await optional('starred messages', () => call('mona', 'GET', '/starred/ids'));
  if (Array.isArray(starred) && starred.length === 0) {
    const list = await optional('conversations', () => call('mona', 'GET', '/conversations'));
    const team = (list?.data ?? []).find((c) => c.title === 'Backend Team');
    if (team) {
      const page = await optional('messages', () =>
        call('mona', 'GET', `/conversations/${team.id}/messages?limit=30`),
      );
      const pick = (page?.data ?? []).find(
        (m) => m.senderId !== ids.mona && m.type === 'TEXT' && m.content,
      );
      if (pick) await optional('star', () => call('mona', 'PUT', `/starred/${pick.id}`));
    }
  }
}


// ─── Timeline ───────────────────────────────────────────────────────────────────
/**
 * Spreads the demo history over the last ten days. Everything above goes through the public API,
 * which always stamps rows "now", so the whole demo would otherwise read as one minute old.
 * Here the conversations are dated newest-first (a real chat on top, the spam thread last), each
 * chat's messages are stepped forward inside it, stories land in the last few hours.
 */
async function timeline() {
  if (!process.env.DATABASE_URL) return;
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const now = Date.now();
  // When each chat last moved: the list reads like a week of real conversation.
  const lastMoved = {
    'Backend Team': 11 * MINUTE,
    'Youssef Ali': 48 * MINUTE,
    'Sara Hassan': 3 * HOUR,
    'Family 🏠': 6 * HOUR,
    'Design Review': 27 * HOUR,
    'Rania Ezz': 2 * DAY,
    'Tariq Fahad': 4 * DAY + 3 * HOUR,
    'Karim Nabil': 7 * DAY,
    'Promo Deals': 9 * DAY,
  };
  try {
    const { rows } = await db.query(`
      SELECT c.id, c.title,
             COALESCE(c.title, (SELECT string_agg(u.display_name, ' · ' ORDER BY u.display_name)
                                  FROM conversation_members m JOIN users u ON u.id = m.user_id
                                 WHERE m.conversation_id = c.id)) AS label
        FROM conversations c`);
    let moved = 0;
    const offsetFor = (label) => {
      // A direct chat's label lists both members ("Mona Adel · Youssef Ali").
      const key = Object.keys(lastMoved).find(
        (name) => name === label || label.split(' · ').includes(name),
      );
      return key ? lastMoved[key] : 3 * DAY;
    };
    for (const conversation of rows) {
      const end = now - offsetFor(conversation.label);
      const { rows: messages } = await db.query(
        'SELECT id, seq FROM messages WHERE conversation_id = $1 AND deleted_at IS NULL ORDER BY seq',
        [conversation.id],
      );
      if (messages.length === 0) continue;
      // Deterministic spacing (no Math.random) so every seed run looks the same.
      const times = [];
      let cursor = end;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        times[i] = new Date(cursor);
        const step = (2 + ((messages[i].seq * 7) % 17)) * MINUTE;
        cursor -= step;
      }
      await db.query(
        `UPDATE messages AS m SET created_at = t.at, updated_at = t.at
           FROM unnest($1::uuid[], $2::timestamptz[]) AS t(id, at) WHERE m.id = t.id`,
        [messages.map((m) => m.id), times.map((t) => t.toISOString())],
      );
      await db.query(
        `UPDATE attachments a SET created_at = m.created_at
           FROM messages m WHERE m.id = a.message_id AND m.conversation_id = $1`,
        [conversation.id],
      );
      await db.query(
        `UPDATE message_reactions r SET created_at = m.created_at + interval '2 minutes'
           FROM messages m WHERE m.id = r.message_id AND m.conversation_id = $1`,
        [conversation.id],
      ).catch(() => undefined);
      await db.query(
        `UPDATE conversations SET created_at = $2, last_activity_at = $3, updated_at = $3 WHERE id = $1`,
        [conversation.id, new Date(times[0].getTime() - DAY).toISOString(), times.at(-1).toISOString()],
      );
      moved += 1;
    }
    // Stories are 24-hour things: the newest a few minutes old, the oldest a few hours.
    await db.query(
      `UPDATE stories s SET created_at = t.at, expires_at = t.at + interval '24 hours'
         FROM (SELECT id, row_number() OVER (ORDER BY created_at DESC) AS n FROM stories) AS t
        WHERE s.id = t.id AND t.n <= 6`,
    ).catch(() => undefined);
    // The spam report was filed shortly after the spam arrived (nine days ago).
    await db.query(
      `UPDATE reports SET created_at = (SELECT max(created_at) + interval '6 minutes'
                                          FROM messages WHERE conversation_id = reports.conversation_id)
        WHERE conversation_id IS NOT NULL`,
    ).catch(() => undefined);
    console.log(`Timeline: ${moved} conversations dated across the last ten days.`);
  } finally {
    await db.end();
  }
}

// ─── Run ─────────────────────────────────────────────────────────────────────────
async function content() {
  for (const key of Object.keys(PEOPLE)) {
    await optional(`profile of ${key}`, () =>
      call(key, 'PATCH', '/users/me', { bio: PEOPLE[key][1] }),
    );
    if (sources[key]) {
      await optional(`photo of ${key}`, async () =>
        call(key, 'PUT', '/users/me/avatar', formWith(await photo(key))),
      );
    }
  }
  await conversations();
  console.log(`Photos: ${downloaded} downloaded, ${bundled} from the bundled copies.`);
  await highlights();
  for (const key of Object.keys(PEOPLE)) {
    await optional('sign-out', () => call(key, 'POST', '/auth/logout'));
  }
}

console.log('Creating demo data…');
try {
  if (await accounts()) {
    await content();
    await timeline();
  } else {
    console.log('Demo conversations already exist; nothing to add.');
    // Stories last 24 hours, so a later run puts fresh ones back and keeps the star.
    await highlights();
    await timeline();
  }
  console.log(`
Demo accounts (password for all: ${PASSWORD})
  mona@wasl.test      main demo user
  youssef@wasl.test   second user: open it in another browser to chat live
  omar@wasl.test      also: sara@, karim@, rania@, tariq@
  admin@wasl.test     moderator (reports queue)
`);
} catch (error) {
  console.error(`\nSeeding failed: ${error.cause?.message ?? error.message}`);
  console.error(`Is the API running at ${API}?`);
  process.exit(1);
}
