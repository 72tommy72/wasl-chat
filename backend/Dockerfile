# Production image of the chat backend (docs/deployment.md).
#
#   docker build -t chat-backend .                       # API and worker (target: runtime)
#   docker build -t chat-backend-migrate --target migrate .  # one-off `prisma migrate deploy`
#
# The same runtime image runs the API (default command) and the worker
# (`node --enable-source-maps dist/worker.js`). Debian slim rather than Alpine: sharp's
# prebuilt libvips binaries and Node's official builds target glibc. Needs BuildKit (the default
# builder since Docker 23) for the npm cache mounts; no `# syntax` line, so offline builders work.

ARG NODE_IMAGE=node:24-bookworm-slim

# ── deps: every dependency (build tools, Prisma CLI) ────────────────────────────────────────
FROM ${NODE_IMAGE} AS deps
# Prisma's schema engine (migrations) links against libssl, which the slim image lacks. The
# application itself does not need it: queries go through node-postgres (ADR-0002).
# Not version-pinned: Debian replaces security updates in place, old versions disappear.
# hadolint ignore=DL3008
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Git hooks are for developer checkouts only.
ENV HUSKY=0
COPY package.json package-lock.json .npmrc prisma.config.ts ./
COPY prisma ./prisma
# Runs `prisma generate` (postinstall), which writes the client to src/generated/prisma.
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

# ── build: compile TypeScript to dist/ ──────────────────────────────────────────────────────
FROM deps AS build
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

# ── migrate: applies pending migrations, then exits (run before rolling out a new version) ──
FROM deps AS migrate
# CHECKPOINT_DISABLE: no update check from the Prisma CLI.
ENV NODE_ENV=production CHECKPOINT_DISABLE=1
# `node` (uid 1000) of the base image; numeric so Kubernetes can enforce runAsNonRoot.
USER 1000:1000
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

# ── prod-deps: runtime dependencies only ───────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY scripts/prune-dev-optional.mjs ./scripts/
# No install scripts: the postinstall needs the Prisma CLI (a dev dependency) and the client is
# already generated and compiled into dist/; sharp and msgpackr ship prebuilt binaries.
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && node scripts/prune-dev-optional.mjs

# ── runtime ────────────────────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Code and dependencies stay owned by root (read-only for the process); only the local file
# storage directory is writable. Mount a volume there when STORAGE_DRIVER=local.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN mkdir -p /app/storage && chown node:node /app/storage
# `node` (uid 1000) of the base image; numeric so Kubernetes can enforce runAsNonRoot.
USER 1000:1000
EXPOSE 3000
# Liveness only (no dependency checks): see ADR-0004. The worker answers it too when
# WORKER_HTTP_PORT equals PORT (3000 by default), as in docker-compose.yml.
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Node runs as PID 1 and handles SIGTERM itself (graceful shutdown, docs/deployment.md).
CMD ["node", "--enable-source-maps", "dist/main.js"]
