# Wasl — review pass, 24 Dec 2026

Reviewed archive: `wasl-final-redis-safe-a9efc389.zip` (23 Dec). Stack: NestJS + PostgreSQL + Redis + Socket.IO API, Next.js 16 web app.

## How this was checked

- Backend installed from its lockfile (`npm ci`), web app installed with `npm install`, all 18 migrations applied to an empty PostgreSQL 16 database, demo data seeded with `node scripts/seed-demo.mjs` (9 accounts, 11 photos), API and web app booted.
- Walked the app signed in as `mona@wasl.test` and `admin@wasl.test` in headless Chrome, capturing every screen at **1440x900** and **390x844**: 46 captures in `review/after/`, with `report.json` listing per-screen console errors, failed requests and overflow. Pre-fix captures are in `review/before/` (desktop complete; the mobile pass is the one the sign-in rate limit killed).
- Result: no console errors and no failed API requests on any screen, no horizontal overflow at 390px, no vertical scroll on the sign-in or create-account pages at 1440x900. The single 404 is the intentional `/nope-does-not-exist` route captured on purpose.

## What was broken, and what changed

1. **Sign-in locked the reviewer out.** The sign-in route allowed 20 attempts per 5 minutes per IP; two walkthroughs from one machine got `429` and stopped the review itself. Every limit is now multiplied by `RATE_LIMIT_SCALE` (`common/rate-limit/rate-limit.guard.ts`, `auth/auth.service.ts`, `config/env.validation.ts`): default `1` for production, `5` in `.env.example` for local demos. Verified: 30 consecutive sign-ins succeed, and the guard spec was updated for the new option.
2. **The demo had no history.** `scripts/seed-demo.mjs` never set a timestamp, so every conversation, message and story carried the database default and the whole app read "5:36 PM" — the minute the seed ran. The seed now ends with a `timeline()` step that dates the demo across the last ten days: each chat's messages stepped forward inside it, chats ordered newest-first (Backend Team 11 min ago → Karim 7 days → the Promo Deals spam thread 9 days ago), stories inside the last few hours, attachments and reactions following their message, reports filed shortly after the spam. Verified on a freshly dropped database: `Timeline: 9 conversations dated across the last ten days.`
3. **The spam thread opened first.** Because everything shared one timestamp, mona's list opened on the blocked "Promo Deals" chat. With real dates a working conversation is on top and the spam thread sits last.
4. **The web app had no lockfile.** `frontend/package-lock.json` did not exist, so installs were not reproducible. It is generated and included.
5. **Node version trap (documented, not changed).** On Node 22 the API crashes at startup with a raw `promisify` TypeError. `README.md` and `engines` already require Node 24.11+, which is correct.

## The two defects from the December gap review

- **Admin one-click state changes: not present in this build.** The report screen requires choosing a verdict (Resolve / Dismiss) plus explicit options (delete message, suspend account) and pressing Apply; suspension asks for confirmation. Nothing on the queue mutates a report.
- **Chat losing messages: tested, not reproducible.** Two browsers, `mona` and `youssef`, on the same direct chat: a message sent from youssef reached mona in under a second, the reply came back, and after a reload both messages were still there from the server. Zero console errors on either side. Evidence in `review/realtime/` (`realtime.json` plus both screens).

## Run it

```bash
# API 3000, web 3001, PostgreSQL 5432, Redis 6379
cd wasl
node start.mjs            # Docker path: database, migrations, demo accounts, both apps
# or, without Docker:
cd backend && cp .env.example .env && npm ci && npm run db:migrate:deploy && npm run db:seed:demo && npm run start:dev
cd frontend && cp .env.example .env.local && npm install && npm run dev
```

Demo accounts: `mona@wasl.test`, `youssef@wasl.test`, `omar@wasl.test`, `sara@wasl.test`, `admin@wasl.test` — password `WaslDemo2026!`.

## Still open

- Voice and video calls need a TURN server to work across restrictive networks (`NEXT_PUBLIC_ICE_SERVERS`).
- Emoji glyphs in the screenshots depend on the machine's emoji font; the app itself renders them with the system font.
