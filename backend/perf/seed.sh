#!/usr/bin/env bash
# Creates (or recreates) a performance database with synthetic data. Development only.
#
#   PERF_DATABASE_URL=postgresql://chat:chat@localhost:5432/chat_perf perf/seed.sh [psql -v options]
#
# Every seeded user (perf_u1 … perf_uN) has the password "perf-password-123"; perf_u1 is the
# "heavy" user who is in every group and in many direct conversations.
set -euo pipefail
cd "$(dirname "$0")/.."

url="${PERF_DATABASE_URL:?set PERF_DATABASE_URL}"
database="$(node -e 'console.log(new URL(process.argv[1]).pathname.slice(1))' "$url")"
case "$database" in
  *_perf) ;;
  *) echo "refusing to seed '$database': the database name must end in _perf" >&2; exit 1 ;;
esac
admin_url="$(node -e 'const u=new URL(process.argv[1]); u.pathname="/postgres"; console.log(u.toString())' "$url")"

psql "$admin_url" -v ON_ERROR_STOP=1 -qc "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE)"
psql "$admin_url" -v ON_ERROR_STOP=1 -qc "CREATE DATABASE \"$database\""
DATABASE_URL="$url" npx prisma migrate deploy >/dev/null

# The same Argon2id parameters as the application (PasswordService).
hash="$(node -e '
  const { argon2Sync, randomBytes } = require("node:crypto");
  const salt = randomBytes(16);
  const hash = argon2Sync("argon2id", { message: Buffer.from("perf-password-123".normalize("NFKC")), nonce: salt, memory: 19456, passes: 2, parallelism: 1, tagLength: 32 });
  const b64 = (b) => b.toString("base64").replace(/=+$/, "");
  console.log(`$argon2id$v=19$m=19456,t=2,p=1$${b64(salt)}$${b64(hash)}`);
')"

time psql "$url" -v ON_ERROR_STOP=1 -v password_hash="$hash" "$@" -f perf/seed.sql
