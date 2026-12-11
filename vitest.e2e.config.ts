import { defineConfig } from "vitest/config";

// Separate config for the live end-to-end suite. It stays out of the default
// `npm test` run, which only globs `src/**`. Run with `npm run test:e2e:run`.
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.test.ts"],
    passWithNoTests: true,
    testTimeout: 60_000,
    hookTimeout: 90_000,
  },
});
