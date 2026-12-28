/**
 * Run through the npm scripts: Nest 12 ships ESM-only packages, which Jest can only `require()`
 * with `node --experimental-vm-modules` on Node >= 24.9.
 *
 * Three suites, selectable with `--selectProjects`:
 * - unit:        src/**\/*.spec.ts — no I/O, no containers needed
 * - integration: test/integration — real PostgreSQL/Redis, one infrastructure piece at a time
 * - e2e:         test/e2e — the full HTTP application against real PostgreSQL/Redis
 *
 * @type {import('jest').Config}
 */
const shared = {
  moduleFileExtensions: ['ts', 'js', 'json'],
  // class-transformer decorators need the Reflect metadata API, as in src/main.ts.
  setupFiles: ['reflect-metadata'],
  testEnvironment: 'node',
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
};

module.exports = {
  projects: [
    {
      ...shared,
      displayName: 'unit',
      testMatch: ['<rootDir>/src/**/*.spec.ts'],
    },
    {
      ...shared,
      displayName: 'integration',
      testMatch: ['<rootDir>/test/integration/**/*.int-spec.ts'],
      setupFiles: ['reflect-metadata', '<rootDir>/test/setup-env.ts'],
      globalSetup: '<rootDir>/test/global-setup.ts',
    },
    {
      ...shared,
      displayName: 'e2e',
      testMatch: ['<rootDir>/test/e2e/**/*.e2e-spec.ts'],
      setupFiles: ['reflect-metadata', '<rootDir>/test/setup-env.ts'],
      globalSetup: '<rootDir>/test/global-setup.ts',
    },
  ],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/generated/**',
    '!src/main.ts',
    '!src/worker.ts',
    '!src/**/*.module.ts',
    '!src/**/*.dto.ts',
  ],
  coverageDirectory: 'coverage',
};
