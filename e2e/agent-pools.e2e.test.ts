/**
 * The `agent-pools` and `agent-queues` cycles against the mock, through the
 * built CLI: dry run shows the plan, apply makes it, a second dry run is
 * empty, an out-of-band change shows as drift that the next apply corrects,
 * and a delete happens only with `owned`.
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
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` first`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset({
    orgs: {
      acme: {
        agentPools: { build: { autoProvision: false, autoUpdate: true }, gpu: { autoProvision: false } },
        projects: { Platform: { queues: ["build"] }, Data: {} },
      },
    },
  });
});

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-agent-pools-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function reconcile(cwd: string, mode: "dry-run" | "apply", cycles = "agent-pools,agent-queues", extra: string[] = []) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  const args = [CLI, "reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--mode", mode, "--cycles", cycles, ...extra];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe("agent-pools cycle", () => {
  const POLICY = `
orgs:
  acme:
    agentPools:
      build:
        autoProvision: true
        autoUpdate: false
      fresh:
        create: true
        autoUpdate: false
`;

  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(POLICY);
    const plan = await reconcile(cwd, "dry-run", "agent-pools");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain("org:acme agent-pools: update agent-pool build autoProvision: false -> true");
    expect(plan.stdout).toContain("org:acme agent-pools: create agent-pool fresh");
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    const applied = await reconcile(cwd, "apply", "agent-pools");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("applied 2, failed 0");
    expect((await reconcile(cwd, "dry-run", "agent-pools")).stdout).toContain("org:acme agent-pools: no changes");

    await mock.control.change({ area: "agentPools", org: "acme", pool: "build", set: { autoUpdate: true } });
    const drift = await reconcile(cwd, "dry-run", "agent-pools");
    expect(drift.stdout).toContain("update agent-pool build autoUpdate: true -> false");
    expect((await reconcile(cwd, "apply", "agent-pools")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "agent-pools")).stdout).toContain("no changes");
  });

  it("a pool is never deleted, owned or not", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    owned: [agent-pool, agent-queue]\n    agentPools:\n      build: {}\n");
    const r = await reconcile(cwd, "apply", "agent-pools");
    expect(r.stdout).toContain("no changes");
    const log = (await mock.control.log()) as { method: string }[];
    expect(log.some((e) => e.method === "DELETE")).toBe(false);
  });

  it("a declared pool that does not exist is an error naming it, exit 3", async () => {
    const r = await reconcile(policyDir("orgs:\n  acme:\n    agentPools:\n      ghost:\n        autoUpdate: true\n"), "dry-run", "agent-pools");
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("ghost");
  });

  it("a field declared on a hosted pool exits 2 and writes nothing", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    agentPools:\n      Azure Pipelines:\n        autoUpdate: false\n      build:\n        autoUpdate: false\n");
    const r = await reconcile(cwd, "apply", "agent-pools");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Azure Pipelines");
    expect(((await mock.control.log()) as { method: string }[]).every((e) => e.method === "GET")).toBe(true);
  });
});

describe("agent-queues cycle", () => {
  const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        agentQueues:
          build: {}
          gpu: {}
`;

  it("dry run plans the add, apply makes it closed to pipelines, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(POLICY);
    const plan = await reconcile(cwd, "dry-run", "agent-queues");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain("project:acme/Platform agent-queues: create agent-queue gpu");
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    await mock.control.clearLog();
    const applied = await reconcile(cwd, "apply", "agent-queues");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("applied 1, failed 0");
    const post = ((await mock.control.log()) as { method: string; path: string; query: Record<string, string> }[]).find((e) => e.method === "POST");
    expect(post).toMatchObject({ path: "/acme/Platform/_apis/distributedtask/queues", query: { authorizePipelines: "false" } });
    expect((await reconcile(cwd, "dry-run", "agent-queues")).stdout).toContain("no changes");

    await mock.control.change({ area: "agentPools", org: "acme", project: "Platform", queue: "gpu", delete: true });
    expect((await reconcile(cwd, "dry-run", "agent-queues")).stdout).toContain("create agent-queue gpu");
    expect((await reconcile(cwd, "apply", "agent-queues")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "agent-queues")).stdout).toContain("no changes");
  });

  it("deletes an undeclared queue only with owned, and never a hosted or provisioned one", async () => {
    await mock.control.change({ area: "agentPools", org: "acme", project: "Platform", addQueue: "gpu" });
    await mock.control.change({ area: "agentPools", org: "acme", pool: "build", set: { autoProvision: true } });
    const policy = (owned: string) => `orgs:\n  acme:\n${owned}    projects:\n      Platform:\n        agentQueues:\n          Default: {}\n`;

    const without = await reconcile(policyDir(policy("")), "apply", "agent-queues");
    expect(without.stdout).toContain("no changes");
    expect(((await mock.control.log()) as { method: string }[]).some((e) => e.method === "DELETE")).toBe(false);

    const cwd = policyDir(policy("    owned: [agent-queue]\n"));
    const plan = await reconcile(cwd, "dry-run", "agent-queues");
    expect(plan.stdout).toContain("delete agent-queue gpu");
    expect(plan.stdout).not.toContain("delete agent-queue Azure Pipelines");
    expect(plan.stdout).not.toContain("delete agent-queue build");
    expect(plan.stdout).toContain("warning: queue build is provisioned by pool build (autoProvision) and is not removed");

    // One delete of two live queues is over the default removal cap, so the apply is blocked until it is overridden.
    const blocked = await reconcile(cwd, "apply", "agent-queues");
    expect(blocked.code).toBe(1);
    expect(blocked.stdout).toContain("blocked by a guardrail");
    const applied = await reconcile(cwd, "apply", "agent-queues", ["--allow-guardrail-override"]);
    expect(applied.stdout).toContain("1 to delete");
    expect(applied.code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "agent-queues")).stdout).toContain("no changes");
    const deletes = ((await mock.control.log()) as { method: string; path: string }[]).filter((e) => e.method === "DELETE");
    expect(deletes).toHaveLength(1);
  });

  it("pools and queues in one run: a pool created in the apply gets its queue", async () => {
    const cwd = policyDir(`orgs:\n  acme:\n    agentPools:\n      fresh:\n        create: true\n    projects:\n      Platform:\n        agentQueues:\n          fresh: {}\n          build: {}\n`);
    const plan = await reconcile(cwd, "dry-run");
    expect(plan.stdout).toContain("create agent-pool fresh");
    expect(plan.stdout).toContain("warning: agent pool fresh does not exist yet");
    const applied = await reconcile(cwd, "apply");
    expect(applied.code).toBe(0);
    expect((await reconcile(cwd, "dry-run")).stdout).not.toContain("create agent-");
  });

  it("an add on a pool that does not exist fails naming it, exit 3", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        agentQueues:\n          ghost: {}\n");
    const r = await reconcile(cwd, "apply", "agent-queues");
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("ghost");
  });
});
