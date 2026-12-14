import { defineConfig } from 'vitest/config';

// Two projects so the fast unit suite runs without MongoDB or FFmpeg fixtures:
//   npm run test:unit         -> unit only (no global setup)
//   npm run test:integration  -> integration (starts one in-memory mongod + media fixtures)
//   npm test                  -> both
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: { NODE_ENV: 'test' },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'html'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/helpers/globalSetup.ts'],
          // Integration tests share one in-memory mongod but use a database per file.
          fileParallelism: true,
        },
      },
    ],
  },
});
