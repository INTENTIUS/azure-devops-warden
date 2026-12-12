import { defineConfig } from "vitest/config";

// The live suite against a real Azure DevOps organization. A person starts it
// with `just e2e-live`; without its variables it skips with one line.
export default defineConfig({
  test: {
    include: ["e2e/live/**/*.e2e.test.ts"],
    // Each write is followed by a pause for the service's read lag.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
