# Wasl — شات لحظي

مشروعين منفصلين جنب بعض، كل واحد ليه `package.json` وإعداداته:

```
wasl/
├── backend/     API: NestJS + PostgreSQL + Redis + Socket.IO   → http://localhost:3000
├── frontend/    Web: Next.js + React + Tailwind                → http://localhost:3001
└── start.mjs    يشغّل الاتنين مرة واحدة
```

## المتطلبات

- Node.js **24.11** أو أحدث
- Docker Desktop (شغّال) علشان PostgreSQL و Redis
- إنترنت أول مرة (تثبيت الباكدجات)

## التشغيل

من جوه فولدر `wasl`:

```bash
node start.mjs
```

السكريبت بيعمل كل ده لوحده: يجهّز `backend/.env`، يثبّت الباكدجات، يشغّل قاعدة البيانات،
يطبّق الـ migrations، يشغّل الباك، يعمل الحسابات التجريبية، وبعدين يشغّل الفرونت.
لما يخلص افتح <http://localhost:3001>.

- `Ctrl+C` يقفل الباك والفرونت. قاعدة البيانات تفضل شغّالة: `cd backend` ثم `npm run infra:down`.
- من غير Docker: شغّل PostgreSQL و Redis بنفسك، حط عناوينهم في `backend/.env`، ثم
  `node start.mjs --no-docker`.
- من غير حسابات تجريبية: `node start.mjs --no-seed`.

## الحسابات التجريبية

الباسورد لكل الحسابات: **`WaslDemo2026!`**

| الإيميل                  | الاستخدام                                      |
| ------------------------ | ---------------------------------------------- |
| `mona@wasl.test`         | الحساب الأساسي: محادثات ومجموعات ورسائل مثبتة  |
| `youssef@wasl.test`      | افتحه في متصفح تاني وجرّب الشات اللحظي مع منى  |
| `omar@wasl.test`         | أدمن في مجموعة Backend Team                    |
| `sara@wasl.test` · `karim@wasl.test` · `rania@wasl.test` · `tariq@wasl.test` | باقي الأعضاء |
| `admin@wasl.test`        | مشرف النظام: صفحة البلاغات والمستخدمين         |

الصور: السكريبت بينزّل صور العرض من روابط جاهزة، ولو الروابط مش شغّالة بيستخدم نسخ
متقصوصة من التصميم موجودة في `backend/scripts/demo-assets`.

## تشغيل كل مشروع لوحده

```bash
# الترمنال الأول
cd backend
cp .env.example .env              # Windows: copy .env.example .env
# غيّر JWT_ACCESS_SECRET لقيمة عشوائية طويلة
npm install
npm run infra:up
npm run db:migrate:deploy
npm run start:dev

# الترمنال التاني
cd frontend
cp .env.example .env.local        # Windows: copy .env.example .env.local
npm install
npm run dev

# مرة واحدة بعد ما الباك يشتغل
cd backend
npm run db:seed:demo
```

## ملاحظات

- في التطوير الإيميلات مش بتتبعت: لينك تفعيل الحساب ولينك استرجاع الباسورد **بيتطبعوا في
  ترمنال الباك**. انسخ اللينك وافتحه.
- لو عملت حسابات كتير أو دخلت غلط كتير، الباك بيقفلك فترة (rate limit). استنى شوية.
- لو بورت 5432 أو 6379 مشغول (PostgreSQL أو Redis متثبتين على الجهاز) اقفلهم، أو استخدم
  `--no-docker`.

## الميزات الجديدة
- **Stories**: صورة (مع caption) أو نص لمدة 24 ساعة، شريط في قائمة الشات، رد على الـ story، مشاهدات، حذف، وتنضيف تلقائي كل ساعة.
- **مكالمات صوت/فيديو** (WebRTC بين شخصين). من غير TURN ممكن متشتغلش بين شبكات معينة؛ ضيف `NEXT_PUBLIC_ICE_SERVERS` في `frontend/.env`.
- **الوسائط والملفات المشتركة** من صفحة معلومات الشات، و **فولدر Work**، و **"ابعت للقناة"** في الـ threads.
- **لوحة الأدمن**: قايمة المستخدمين مع إيقاف/تفعيل.
- المايجريشنز الجديدة بتتطبق لوحدها مع `start.mjs`، أو `npm run db:migrate:deploy` ثم `npx prisma generate`.
- تسجيل الدخول بـ GitHub/Passkey اتشال من الشاشة لأن الباك مفيهوش دعمهم.

- شاشات جديدة (stories، مكالمات، وسائط، Work/thread، أدمن، Schedule، Confirm، empty، الاتصال، 404/500) اتطبقت. اللي مفيهوش باك: تكرار الرسالة المجدولة، قلب الكاميرا، لون خلفية الـ story النصية.

## Live demo runs on NestJS 11

The live deployment is built from the `deploy/nest-11` branch, where the framework
packages are pinned to NestJS 11. NestJS 12 ships as ES modules only, and the free
serverless host loads the compiled app as CommonJS, so every request failed with
`ERR_REQUIRE_ESM`. Nothing else about the application changes.

The original NestJS 12 line is untouched on `main`.
