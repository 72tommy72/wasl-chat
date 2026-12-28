# ADR-0001: Modular monolith on NestJS 12 (CommonJS), Node.js 24, TypeScript 6

- Status: Accepted
- Date: 2026-09-26
- Phase: 0

## Context

The backend has to support REST, WebSockets, background jobs and several feature areas
(auth, users, conversations, messages, presence, notifications, search, ...). It must be
maintainable for years by engineers who did not write it, and it must not pay distributed-system
costs before there is a requirement for them.

When the project started (September 2026) the current releases were:

- **NestJS 12.1**, whose packages are published as ESM. CommonJS applications remain supported
  through Node's `require(esm)`. Jest can load those ESM packages only on Node.js >= 24.9, and
  only with `node --experimental-vm-modules`.
- **TypeScript 7.0** (the native Go compiler). typescript-eslint (`<6.1`), ts-jest (`<7`) and the
  Nest CLI (bundles `~6.0`) do not support it yet.

## Decision

1. **One deployable, split into feature modules** (`src/<feature>/`) with infrastructure modules
   (`src/infrastructure/`) and cross-cutting code (`src/common/`). Modules talk through injected
   services, not through each other's persistence. No microservices, message brokers or CQRS
   until a concrete requirement justifies them.
2. **NestJS 12, application compiled to CommonJS.** This keeps Jest + ts-jest (a project
   requirement) working with ESM-only Nest packages. The npm scripts run Jest through
   `node --experimental-vm-modules`, as the official Nest 12 CommonJS starter does.
3. **Node.js 24 LTS** (`engines: >=24.11.0`, enforced by `engine-strict=true` in `.npmrc`).
4. **TypeScript 6.0.x** (`~6.0.3`), strict mode plus `noUncheckedIndexedAccess`,
   `noImplicitOverride` and `noImplicitReturns`.
5. Prefer framework built-ins over extra dependencies when they are equivalent. For example,
   Nest 12's `app.useSecurityHeaders()` (same defaults as helmet 8) is used instead of helmet.

## Consequences

- One process to run, debug and deploy. Module boundaries keep the option to extract a service
  later (e.g. the realtime gateway) without a rewrite.
- Developers need Node 24. `npm install` fails fast on older versions with an engines error.
- Jest prints `ExperimentalWarning: VM Modules is an experimental feature`. This is expected and
  harmless.
- Moving to ESM (`"type": "module"`, Vitest) or to TypeScript 7 is a later, isolated change,
  once the toolchain supports it. Revisit when typescript-eslint and ts-jest support TS 7.
