// Used by the Dockerfile after `npm ci --omit=dev`.
//
// npm keeps a development package in a production install when it is also an *optional peer*
// of a production dependency (lockfile flag `devOptional`): here the Prisma CLI (an optional
// peer of @prisma/client) with its tree, and TypeScript (of @nestjs/swagger), about 150 MB the
// application never loads. A `devOptional` package is by definition not required by any
// production dependency, so removing it is safe; the image smoke test checks it.
import { readFileSync, rmSync } from 'node:fs';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
let removed = 0;
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path.startsWith('node_modules/') && entry.devOptional === true) {
    rmSync(path, { recursive: true, force: true });
    removed += 1;
  }
}
// Command shims of removed packages (prisma, tsc) would point nowhere.
rmSync('node_modules/.bin', { recursive: true, force: true });
process.stdout.write(`pruned ${removed} development-only optional packages\n`);
