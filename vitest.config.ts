import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'demo/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/index.ts'],
      // A ratchet, not a target. These sit just under the current numbers so the
      // gate fails on regression rather than failing permanently: the 80/80/75
      // they replace had never been met, which meant `test:coverage` was always
      // red and told nobody anything.
      //
      // What is left is mostly network clients whose value under mocks is low:
      // sentry-client, delivery/feedback, git-history (shells out to git) and
      // the process entrypoints. Raise each floor as any of that lands.
      thresholds: {
        lines: 89,
        functions: 89,
        branches: 93,
        statements: 89,
      },
    },
  },
});
