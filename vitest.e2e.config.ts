import { defineConfig } from "vitest/config";

// The hermetic end-to-end suite: the stateful mock (e2e/mock-azure-devops)
// on localhost and the built CLI. No network beyond localhost. Runs in
// `just check` through `just e2e`, after the build. The live suite under
// e2e/live has its own config, vitest.live.config.ts.
export default defineConfig({
  test: {
    include: ["e2e/**/*.e2e.test.ts"],
    exclude: ["e2e/live/**", "**/node_modules/**"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
