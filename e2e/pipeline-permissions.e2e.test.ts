/**
 * The pipeline-permissions cycle, through the built CLI against the mock:
 * dry run shows the plan, apply makes it, a second dry run is empty, and an
 * out-of-band change shows as drift that the next apply corrects.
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

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        serviceConnections:
          azure-prod:
            pipelines: [deploy-api]
        environments:
          prod:
            pipelines: all
        variableGroups:
          app-settings:
            pipelines: [deploy-api, build-api]
        agentQueues:
          Default:
            pipelines: []
        repos:
          api:
            pipelines: [build-api]
`;

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-pipeline-permissions-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function reconcile(cwd: string, mode: "dry-run" | "apply", cycles = "pipeline-permissions") {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  const args = [CLI, "reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--mode", mode, "--cycles", cycles];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const read = (type: string, resource: string) => mock.control.change({ area: "pipelinePermissions", org: "acme", project: "Platform", type, resource, read: true }) as Promise<{
  allPipelines: { authorized: boolean };
  pipelines: Array<{ id: number }>;
}>;

beforeEach(async () => {
  await mock.control.reset();
  // The seed types do not list every area's section, so the project seed goes in as a plain object.
  const platform = {
    serviceEndpoints: { "azure-prod": {} },
    environments: { prod: {} },
    variableGroups: { "app-settings": { variables: { a: { value: "1" } } } },
    repos: { api: {} },
    pipelines: [{ name: "deploy-api" }, { name: "build-api" }, { name: "other" }],
  };
  await mock.control.seed({ orgs: { acme: { projects: { Platform: platform } } } });
  // The first read of a project's queues provisions the ones its pools carry.
  await reconcile(policyDir(POLICY), "dry-run", "agent-queues");
  const set = (type: string, resource: string, s: object) => mock.control.change({ area: "pipelinePermissions", org: "acme", project: "Platform", type, resource, set: s });
  await set("endpoint", "azure-prod", { allPipelines: true });
  await set("variablegroup", "app-settings", { pipelines: ["other"] });
  await set("queue", "Default", { pipelines: ["other"] });
});

describe("pipeline-permissions cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(POLICY);
    const plan = await reconcile(cwd, "dry-run");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain('project:acme/Platform pipeline-permissions: update pipeline-permission service-connection/azure-prod allPipelines: true -> false');
    expect(plan.stdout).toContain('pipelines: [] -> ["deploy-api"]');
    expect(plan.stdout).toContain("update pipeline-permission environment/prod allPipelines: false -> true");
    expect(plan.stdout).toContain('update pipeline-permission variable-group/app-settings pipelines: ["other"] -> ["build-api","deploy-api"]');
    expect(plan.stdout).toContain('update pipeline-permission agent-queue/Default pipelines: ["other"] -> []');
    expect(plan.stdout).toContain('update pipeline-permission repository/api pipelines: [] -> ["build-api"]');
    expect(plan.stdout).toContain("service connection 'azure-prod' is open to all pipelines and the policy lists pipelines: open access is being closed");

    const applied = await reconcile(cwd, "apply");
    expect(applied.stderr).toBe("");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("applied 5, failed 0");
    expect((await read("endpoint", "azure-prod")).allPipelines.authorized).toBe(false);
    expect((await read("environment", "prod")).allPipelines.authorized).toBe(true);
    expect((await read("variablegroup", "app-settings")).pipelines).toHaveLength(2);
    expect((await read("queue", "Default")).pipelines).toEqual([]);

    expect((await reconcile(cwd, "dry-run")).stdout).toContain("project:acme/Platform pipeline-permissions: no changes");

    await mock.control.change({ area: "pipelinePermissions", org: "acme", project: "Platform", type: "environment", resource: "prod", set: { allPipelines: false } });
    await mock.control.change({ area: "pipelinePermissions", org: "acme", project: "Platform", type: "endpoint", resource: "azure-prod", set: { pipelines: ["deploy-api", "other"] } });
    const drift = await reconcile(cwd, "dry-run");
    expect(drift.stdout).toContain("environment/prod allPipelines: false -> true");
    expect(drift.stdout).toContain('service-connection/azure-prod pipelines: ["deploy-api","other"] -> ["deploy-api"]');
    expect((await reconcile(cwd, "apply")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run")).stdout).toContain("no changes");
  });

  it("leaves a resource without a pipelines field alone", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        environments:\n          prod:\n            description: x\n");
    const r = await reconcile(cwd, "apply");
    expect(r.code).toBe(0);
    expect((await mock.control.log()).some((e: { method: string; path: string }) => e.method !== "GET" && e.path.includes("pipelinepermissions"))).toBe(false);
  });

  it("names an unknown pipeline, exits 2, and still reconciles the other resources", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        environments:\n          prod:\n            pipelines: [ghost]\n        variableGroups:\n          app-settings:\n            pipelines: all\n");
    const r = await reconcile(cwd, "apply");
    expect(r.code).toBe(2);
    expect(r.stderr + r.stdout).toContain("pipeline 'ghost' was not found in project 'Platform'");
    expect((await read("variablegroup", "app-settings")).allPipelines.authorized).toBe(true);
    expect((await read("environment", "prod")).allPipelines.authorized).toBe(false);
  });

  it("sends the preview api version on every request", async () => {
    await reconcile(policyDir(POLICY), "apply");
    const mine = (await mock.control.log()).filter((e) => e.path.includes("pipelinepermissions"));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((e) => e.apiVersion === "7.1-preview.1")).toBe(true);
  });
});
