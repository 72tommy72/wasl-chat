import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'prisma/config';

// The Prisma CLI does not read .env on its own; load it for local development.
// In CI/production the variables come from the real environment and no .env file exists.
loadDotenv({ quiet: true });

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Optional on purpose: `prisma generate` must work without a database (e.g. on `npm install`).
    // Commands that need a connection (migrate, db pull, studio) fail with a clear error if it is unset.
    url: process.env.DATABASE_URL,
  },
});
