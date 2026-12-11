/**
 * The scenarios of the live suite, run against the mock: each declares a
 * policy, runs the built CLI in dry-run and apply, changes the object behind
 * the warden's back with a plain REST call, and reads it back. The same code
 * runs against a real organization from `e2e/live/live.e2e.test.ts`.
 */

import { afterAll, beforeAll, describe } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API_URL_ENV } from "../src/auth/options.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";
import { defineScenarios, mockFixtures, type Target } from "./scenarios.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let mock: RunningMock;
let target: Target;

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` (just e2e does) before the hermetic suite`);
  mock = await startMock();
  // As in the organization the live suite first ran against: an organization-level setting holds
  // statusBadgesArePrivate, so the pipeline settings scenario has to find another setting.
  await mock.control.change({ area: "buildGeneralSettings", org: "acme", project: "Platform", enforce: ["statusBadgesArePrivate"] });
  target = {
    kind: "mock",
    org: "acme",
    project: "Platform",
    prefix: "adw-mock",
    baseUrl: mock.url,
    authorization: `Bearer ${mock.tokens.bearer}`,
    cli: CLI,
    cliEnv: { AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url },
    cliArgs: ["--auth", "bearer"],
    fixtures: mockFixtures(
      () => target,
      async (project, name) => {
        await mock.control.seed({ orgs: { acme: { projects: { [project]: { pipelines: [{ name }] } } } } } as never);
      },
    ),
  };
});
afterAll(async () => {
  await mock?.close();
});

describe("the live scenarios against the mock", () => {
  defineScenarios(() => target);
});
