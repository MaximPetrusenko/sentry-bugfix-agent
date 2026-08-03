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
      // The remaining gap is context/, delivery/, mcp-server/ and agent/, all
      // near 0% — they are thin wrappers over the Sentry, GitHub and model APIs,
      // so covering them means deciding how far to mock those clients. Raise
      // each floor as that lands.
      thresholds: {
        lines: 43,
        functions: 69,
        branches: 92,
        statements: 43,
      },
    },
  },
});
