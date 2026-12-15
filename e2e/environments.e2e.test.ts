/**
 * The environments cycle, through the built CLI against the mock.
 * Part of the hermetic suite; `just e2e` builds first.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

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
  await mock.control.seed({
    orgs: {
      acme: {
        identities: [{ name: "Jane Doe", mail: "jane@acme.example" }, { name: "Release Approvers", group: true }],
        projects: { Platform: { environments: { legacy: { description: "Old" } } } },
      },
    },
  });
});

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        environments:
          prod:
            description: Production
            checks:
              approval:
                approvers: [Jane Doe, Release Approvers]
                minRequiredApprovers: 1
                instructions: Check the change
                executionOrder: anyOrder
                timeout: 1440
              businessHours:
                businessDays: [Monday, Tuesday, Wednesday]
                timeZone: UTC
                startTime: "04:00"
                endTime: "11:00"
              tasks:
                - displayName: Branch control
                  definitionRef: { id: aaaaaaaa-0000-4000-8000-000000000001, name: evaluateBranchProtection, version: 0.0.1 }
                  inputs: { allowedBranches: refs/heads/main }
                  retryInterval: 5
`;

const ARGS = ["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--cycles", "environments"];

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-env-"));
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

const withOwned = (yaml: string, owned: string) => yaml.replace("  acme:\n", `  acme:\n    owned: [${owned}]\n`);

describe("environments against the mock", () => {
  it("dry run shows the plan and writes nothing; apply makes it; a second dry run is empty", async () => {
    const cwd = policyDir(POLICY);
    await mock.control.clearLog();
    const dry = await cli([], cwd);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("project:acme/Platform environments: create environment prod");
    expect(dry.stdout).toContain("create environment-check prod/approval");
    expect(dry.stdout).toContain("create environment-check prod/business-hours");
    expect(dry.stdout).toContain("create environment-check prod/task:Branch control");
    expect((await mock.control.log()).every((e) => e.method === "GET")).toBe(true);

    await mock.control.clearLog();
    const applied = await cli(["--mode", "apply"], cwd);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("project:acme/Platform environments: applied 4, failed 0");
    const log = await mock.control.log();
    const writes = log.filter((e) => e.method !== "GET");
    expect(writes.map((e) => `${e.method} ${e.path.replace("/acme/Platform/_apis/", "")}`)).toEqual([
      "POST distributedtask/environments",
      "POST pipelines/checks/configurations",
      "POST pipelines/checks/configurations",
      "POST pipelines/checks/configurations",
    ]);
    // the checks half runs on the preview API, the environments half on GA
    expect(new Set(log.filter((e) => e.path.includes("pipelines/checks")).map((e) => e.apiVersion))).toEqual(new Set(["7.1-preview.1"]));
    expect(new Set(log.filter((e) => e.path.includes("distributedtask/environments")).map((e) => e.apiVersion))).toEqual(new Set(["7.1"]));
    expect(log.some((e) => e.query?.$expand === "settings")).toBe(false); // nothing to read on a first apply: the environment did not exist yet
    const approvalWrite = writes.find((e) => (e.body as { type?: { name?: string } }).type?.name === "Approval")!;
    expect((approvalWrite.body as { timeout: number }).timeout).toBe(1440);
    expect((approvalWrite.body as { settings: { approvers: unknown[] } }).settings.approvers).toHaveLength(2);

    await mock.control.clearLog();
    const again = await cli([], cwd);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("project:acme/Platform environments: no changes");
    expect((await mock.control.log()).some((e) => e.path.includes("pipelines/checks") && e.query?.$expand === "settings")).toBe(true);
  });

  it("an out-of-band change shows as drift, sends no write in a dry run, and the next apply corrects it", async () => {
    const cwd = policyDir(POLICY);
    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", set: { description: "Changed" } });
    await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", check: "approval", set: { settings: { minRequiredApprovers: 2 }, timeout: 60 } });
    await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", check: "business-hours", set: { settings: { inputs: { businessDays: "Monday", timeZone: "UTC", startTime: "04:00", endTime: "17:00" } } } });
    await mock.control.clearLog();

    const dry = await cli([], cwd);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('description: "Changed" -> "Production"');
    expect(dry.stdout).toContain("minRequiredApprovers: 2 -> 1");
    expect(dry.stdout).toContain("timeout: 60 -> 1440");
    expect(dry.stdout).toContain('endTime: "17:00" -> "11:00"');
    expect(dry.stdout).toContain('businessDays: ["Monday"] -> ["Monday","Tuesday","Wednesday"]');
    expect((await mock.control.log()).filter((e) => e.method !== "GET")).toEqual([]);

    const fix = await cli(["--mode", "apply"], cwd);
    expect(fix.code).toBe(0);
    const writes = (await mock.control.log()).filter((e) => e.method === "PATCH");
    expect(writes).toHaveLength(3);
    // an update keeps the settings the policy does not manage
    const approvalPatch = writes.find((e) => (e.body as { type?: { name: string } }).type?.name === "Approval")!;
    expect(approvalPatch.body).toMatchObject({ timeout: 1440, settings: { minRequiredApprovers: 1, instructions: "Check the change", executionOrder: "anyOrder" } });
    expect((approvalPatch.body as { settings: { approvers: unknown[] } }).settings.approvers).toHaveLength(2);
    expect((await cli([], cwd)).stdout).toContain("environments: no changes");
  });

  it("deletes an environment and a check only when owned lists their type", async () => {
    const cwd = policyDir(POLICY);
    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", addCheck: { type: "approval", settings: { approvers: [] }, timeout: 5 } });
    // the mock holds two approvals now; the policy declares one approval and drops businessHours and tasks
    const slim = POLICY.slice(0, POLICY.indexOf("              businessHours:"));

    const kept = await cli(["--mode", "apply"], policyDir(slim));
    expect(kept.code).toBe(0);
    expect(kept.stdout).not.toContain("delete environment");

    const dry = await cli([], policyDir(withOwned(slim, "environment, environment-check")));
    expect(dry.stdout).toContain("delete environment-check prod/business-hours");
    expect(dry.stdout).toContain("delete environment legacy");
    expect(dry.stdout).not.toContain("delete environment-check prod/task");

    // two of the four live entries go, over the default removal cap, so the apply asks for the override
    const blocked = await cli(["--mode", "apply"], policyDir(withOwned(slim, "environment, environment-check")));
    expect(blocked.code).toBe(1);
    const gone = await cli(["--mode", "apply", "--allow-guardrail-override"], policyDir(withOwned(slim, "environment, environment-check")));
    expect(gone.code).toBe(0);
    const after = await cli([], policyDir(withOwned(slim, "environment, environment-check")));
    expect(after.stdout).toContain("environments: no changes");
  });

  it("reports a live check the warden does not model as unmanaged and does not delete it", async () => {
    const cwd = policyDir(POLICY);
    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", addCheck: { type: "task", settings: { displayName: "Exclusive lock", definitionRef: { id: "x", name: "mutex", version: "0.0.1" }, inputs: { lockBehavior: "sequential" } }, timeout: 1 } });
    const r = await cli(["--mode", "apply"], policyDir(withOwned(POLICY, "environment-check")));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("environments: no changes");
    expect(`${r.stdout}${r.stderr}`).toContain("warning: environment prod: task check 'Exclusive lock' is not declared under checks.tasks and is left as it is");
  });

  it("an unknown approver is a policy error naming it, exit 2 as for an unknown reviewer, and nothing is written", async () => {
    const r = await cli(["--mode", "apply"], policyDir(POLICY.replace("Release Approvers", "Nobody Here")));
    expect(r.code).toBe(2);
    expect(`${r.stdout}${r.stderr}`).toContain("approver 'Nobody Here' matches no user or group");
    expect((await mock.control.log()).filter((e) => e.method !== "GET")).toEqual([]);
  });

  it("two task checks with one displayName stop the run with exit 2 before any request", async () => {
    const twice = POLICY.replace("                  retryInterval: 5\n", "                  retryInterval: 5\n                - displayName: branch control\n");
    const r = await cli([], policyDir(twice));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("duplicate displayName");
    expect(await mock.control.log()).toEqual([]);
  });

  it("a policy that declares no environments sends no request", async () => {
    const r = await cli([], policyDir("orgs:\n  acme:\n    projects:\n      Platform: {}\n"));
    expect(r.code).toBe(0);
    expect(await mock.control.log()).toEqual([]);
  });
});
