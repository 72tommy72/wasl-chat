# Wasl — web app

Next.js (App Router) + React + TypeScript + Tailwind CSS 4 + Socket.IO client. The screens follow
the Wasl design: a mobile layout below 768px and the desktop layout from there up.

## Run

The API ([`../backend`](../backend)) must be running and must allow this origin
(`CORS_ORIGINS=http://localhost:3001`, `WEB_APP_URL=http://localhost:3001`).

```bash
cp .env.example .env.local   # Windows: copy .env.example .env.local
npm install
npm run dev                  # http://localhost:3001
```

`npm run build` then `npm start` for a production build. `npm run typecheck` checks the types.

| Variable                       | Meaning                                                             |
| ------------------------------ | ------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_URL`          | Address of the API (default `http://localhost:3000`)                |
| `NEXT_PUBLIC_CAPTCHA_SITE_KEY` | Only when the API has `CAPTCHA_PROVIDER` set to turnstile or hcaptcha |

## Layout

```
src/app          pages (one folder per route)
src/components   shared UI, the app shell and the chat screens
src/lib          API client, realtime connection, state and formatting
```

Tokens are kept in `localStorage`, or in `sessionStorage` when "Remember this device" is off.
