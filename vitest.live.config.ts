import { defineConfig } from "vitest/config";

// The live suite against a real Azure DevOps organization. A person starts it
// with `just e2e-live`; without its variables it skips with one line.
export default defineConfig({
  test: {
    include: ["e2e/live/**/*.e2e.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 90_000,
  },
});
