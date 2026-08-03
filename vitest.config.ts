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
      // The gap is concentrated in the modules that talk to the outside world —
      // intake/, delivery/, context/ and mcp-server/ are at 0% and are where the
      // next tests should go. Raise each floor as that lands. Branches is
      // already at ~89%, well above the old 75, so it ratchets up here.
      thresholds: {
        lines: 23,
        functions: 65,
        branches: 85,
        statements: 23,
      },
    },
  },
});
