/**
 * The pipeline-settings cycle, through the built CLI against the mock.
 * Part of the hermetic suite; `just e2e` builds first.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRequestBudget } from "../src/auth/budget.js";
import { createClient } from "../src/auth/client.js";
import { API_URL_ENV } from "../src/auth/options.js";
import { Secret } from "../src/auth/secret.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";
import { readPipelineSettings } from "./scenarios.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let mock: RunningMock;

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` (just e2e does) before the hermetic suite`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        pipelineSettings:
          forkProtectionEnabled: true
          enforceJobAuthScope: false
          statusBadgesArePrivate: true
`;

const ARGS = ["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--cycles", "pipeline-settings"];

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-ps-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function cli(extra: string[], cwd: string) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...ARGS, ...extra], { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const settings = () =>
  readPipelineSettings(
    createClient({ organization: "acme", auth: "bearer", token: new Secret(mock.tokens.bearer), apiUrl: mock.url }),
    createRequestBudget(10),
    "Platform",
  );

describe("pipeline-settings against the mock", () => {
  it("dry run shows the plan and writes nothing; apply makes it; a second dry run is empty", async () => {
    const cwd = policyDir(POLICY);
    const before = await settings();
    expect(Object.keys(before)).toHaveLength(19);

    await mock.control.clearLog();
    const dry = await cli([], cwd);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("project:acme/Platform pipeline-settings: update pipeline-settings Platform forkProtectionEnabled: false -> true");
    expect(dry.stdout).toContain("enforceJobAuthScope: true -> false");
    expect(dry.stdout).toContain("statusBadgesArePrivate: false -> true");
    const log = await mock.control.log();
    expect(log.map((e) => e.method)).toEqual(["GET"]);
    expect(await settings()).toEqual(before);

    await mock.control.clearLog();
    const applied = await cli(["--mode", "apply"], cwd);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("project:acme/Platform pipeline-settings: applied 1, failed 0");
    const writes = (await mock.control.log()).filter((e) => e.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({ forkProtectionEnabled: true, enforceJobAuthScope: false, statusBadgesArePrivate: true });
    expect(await settings()).toEqual({ ...before, forkProtectionEnabled: true, enforceJobAuthScope: false, statusBadgesArePrivate: true });

    const again = await cli([], cwd);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("project:acme/Platform pipeline-settings: no changes");
  });

  it("an out-of-band change shows as drift, sends no write in a dry run, and the next apply corrects it", async () => {
    const cwd = policyDir(POLICY);
    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    await mock.control.change({ area: "buildGeneralSettings", org: "acme", project: "Platform", set: { forkProtectionEnabled: false, publishPipelineMetadata: true } });
    await mock.control.clearLog();

    const dry = await cli([], cwd);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("forkProtectionEnabled: false -> true");
    // publishPipelineMetadata is not declared, so its change is not drift.
    expect(dry.stdout).not.toContain("publishPipelineMetadata");
    expect((await mock.control.log()).filter((e) => e.method !== "GET")).toEqual([]);

    const fix = await cli(["--mode", "apply"], cwd);
    expect(fix.code).toBe(0);
    expect((await settings()).forkProtectionEnabled).toBe(true);
    expect((await settings()).publishPipelineMetadata).toBe(true);
    expect((await cli([], cwd)).stdout).toContain("pipeline-settings: no changes");
  });

  it("a setting the organization holds is a failed change that says so, and the run exits 3", async () => {
    await mock.control.change({ area: "buildGeneralSettings", org: "acme", project: "Platform", enforce: ["enforceJobAuthScope"] });
    const r = await cli(["--mode", "apply"], policyDir(POLICY));
    expect(r.code).toBe(3);
    expect(r.stdout).toContain("project:acme/Platform pipeline-settings: applied 0, failed 1");
    expect(r.stderr).toContain("an organization-level setting may hold it");
    expect(r.stderr).toContain("enforceJobAuthScope is true, not false");
    expect(r.stderr).not.toContain(mock.tokens.bearer);
  });

  it("a policy that declares no pipelineSettings sends no request", async () => {
    const r = await cli([], policyDir("orgs:\n  acme:\n    projects:\n      Platform: {}\n"));
    expect(r.code).toBe(0);
    expect(await mock.control.log()).toEqual([]);
  });

  it("a setting the schema does not know stops the run with exit 2 before any request", async () => {
    const r = await cli([], policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        pipelineSettings:\n          restrictEolNodeVersions: true\n"));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("restrictEolNodeVersions");
    expect(await mock.control.log()).toEqual([]);
  });
});
