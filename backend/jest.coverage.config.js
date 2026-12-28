/**
 * Coverage over all three suites (`npm run test:cov:all`, used by CI). A drop below these
 * thresholds fails the run. They sit a little under the measured values (statements 96 %,
 * branches 82 %, functions 97 %, lines 98 %), so coverage cannot erode unnoticed. Unit-only
 * coverage (`npm run test:cov`) is lower by design and has no threshold.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Jest loads CommonJS configs
  ...require('./jest.config.js'),
  coverageThreshold: {
    global: { statements: 94, branches: 80, functions: 95, lines: 96 },
  },
};
