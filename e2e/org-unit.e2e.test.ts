/**
 * The `projects` and `repos` cycles against the mock, through the built CLI:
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
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` first`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-org-unit-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function reconcile(cwd: string, mode: "dry-run" | "apply", cycles = "projects,repos") {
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

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        description: Platform team
        repos:
          api:
            defaultBranch: trunk
          web:
            archived: true
          docs: {}
      Fresh:
        create: true
        description: New project
`;

describe("projects cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(POLICY);
    const plan = await reconcile(cwd, "dry-run", "projects");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain('org:acme projects: update project Platform description: "Platform services" -> "Platform team"');
    expect(plan.stdout).toContain("org:acme projects: create project Fresh description:");
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    const applied = await reconcile(cwd, "apply", "projects");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("applied 2, failed 0");

    const again = await reconcile(cwd, "dry-run", "projects");
    expect(again.stdout).toContain("org:acme projects: no changes");

    await mock.control.change({ area: "projects", org: "acme", project: "Platform", set: { description: "changed behind your back" } });
    const drift = await reconcile(cwd, "dry-run", "projects");
    expect(drift.stdout).toContain('description: "changed behind your back" -> "Platform team"');
    expect((await reconcile(cwd, "apply", "projects")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "projects")).stdout).toContain("no changes");
  });

  it("renames through previously, as one update", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Core:\n        previously: Data\n");
    const plan = await reconcile(cwd, "dry-run", "projects");
    expect(plan.stdout).toContain('update project Core name: "Data" -> "Core"');
    expect(plan.stdout).not.toContain("create project");
    expect((await reconcile(cwd, "apply", "projects")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "projects")).stdout).toContain("no changes");
  });

  it("a declared project that does not exist is an error naming it, exit 3", async () => {
    const r = await reconcile(policyDir("orgs:\n  acme:\n    projects:\n      Ghost: {}\n"), "dry-run", "projects");
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("Ghost");
  });

  it("a failed operation is a failed change, exit 3", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        description: Nope\n");
    await mock.control.change({ area: "operations", org: "acme", failNext: true });
    const r = await reconcile(cwd, "apply", "projects");
    expect(r.code).toBe(3);
    expect(r.stdout).toContain("applied 0, failed 1");
    expect(r.stderr).toContain("the operation failed");
  });

  it("reports a public project and does not change its visibility", async () => {
    await mock.control.change({ area: "projects", org: "acme", project: "Data", set: { visibility: "public" } });
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Data:\n        description: Data pipelines\n");
    const r = await reconcile(cwd, "apply", "projects");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning: project Data is public");
    const log = (await mock.control.log()) as Array<{ method: string; path: string }>;
    expect(log.some((e) => e.method !== "GET")).toBe(false);
    const state = await fetch(`${mock.url}/acme/_apis/projects?api-version=7.1`, { headers: { Authorization: `Bearer ${mock.tokens.bearer}` } });
    expect(JSON.stringify(await state.json())).toContain('"visibility":"public"');
  });

  it("never deletes a project the policy does not name, even when owned lists project", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    owned: [project]\n    projects:\n      Platform: {}\n");
    const r = await reconcile(cwd, "apply", "projects");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("no changes");
    expect((await mock.control.log()).some((e: { method: string }) => e.method === "DELETE")).toBe(false);
  });
});

describe("repos cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(POLICY.replace(/      Fresh:[\s\S]*$/, ""));
    const plan = await reconcile(cwd, "dry-run", "repos");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain('project:acme/Platform repos: update repo api defaultBranch: "refs/heads/main" -> "refs/heads/trunk"');
    expect(plan.stdout).toContain("update repo web archived: false -> true");
    expect(plan.stdout).toContain("create repo docs");
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    expect((await reconcile(cwd, "apply", "repos")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "repos")).stdout).toContain("project:acme/Platform repos: no changes");

    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "api", set: { defaultBranch: "refs/heads/other" } });
    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "web", set: { isDisabled: false } });
    const drift = await reconcile(cwd, "dry-run", "repos");
    expect(drift.stdout).toContain('defaultBranch: "refs/heads/other" -> "refs/heads/trunk"');
    expect(drift.stdout).toContain("archived: false -> true");
    expect((await reconcile(cwd, "apply", "repos")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "repos")).stdout).toContain("no changes");
  });

  it("renames a repository through previously and leaves an undeclared one alone", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    owned: [repo]\n    projects:\n      Platform:\n        repos:\n          gateway:\n            previously: api\n");
    const plan = await reconcile(cwd, "dry-run", "repos");
    expect(plan.stdout).toContain('update repo gateway name: "api" -> "gateway"');
    expect(plan.stdout).not.toContain("web");
    expect((await reconcile(cwd, "apply", "repos")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "repos")).stdout).toContain("no changes");
  });

  it("a repository created with a default branch and no initialize is made, the plan says to push the branch first, and no default is sent", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        repos:\n          docs:\n            defaultBranch: main\n");
    const dry = await reconcile(cwd, "dry-run", "repos");
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("warning: repo docs is new and declares defaultBranch refs/heads/main");
    expect(dry.stdout).toContain("push it first, or declare initialize: true");
    const applied = await reconcile(cwd, "apply", "repos");
    expect(applied.code).toBe(0);
    expect(applied.stderr).not.toContain("TF401020");
    const log = (await mock.control.log()) as { method: string; path: string }[];
    expect(log.filter((e) => e.method !== "GET").map((e) => `${e.method} ${e.path}`)).toEqual(["POST /acme/Platform/_apis/git/repositories"]);
  });

  it("a repository declared with initialize is made with its default branch in one apply, and a second apply writes nothing", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        repos:\n          docs:\n            defaultBranch: main\n            initialize: true\n");
    const dry = await reconcile(cwd, "dry-run", "repos");
    expect(dry.stdout).toContain("create repo docs initialize: true");
    expect(dry.stdout).not.toContain("warning:");
    const applied = await reconcile(cwd, "apply", "repos");
    expect(applied.code, applied.stderr).toBe(0);
    const log = (await mock.control.log()) as { method: string; path: string; body?: any }[];
    const writes = log.filter((e) => e.method !== "GET");
    const push = writes.filter((e) => e.path.endsWith("/pushes"));
    expect(push).toHaveLength(1);
    expect(push[0].body.refUpdates).toEqual([{ name: "refs/heads/main", oldObjectId: "0".repeat(40) }]);
    expect(push[0].body.commits).toHaveLength(1);
    const again = await reconcile(cwd, "dry-run", "repos");
    expect(again.stdout).toContain("no changes");
    await mock.control.clearLog();
    expect((await reconcile(cwd, "apply", "repos")).code).toBe(0);
    expect(((await mock.control.log()) as { method: string }[]).filter((e) => e.method !== "GET")).toEqual([]);
  });

  it("initialize on a repository that exists, with a branch, sends no push", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        repos:\n          api:\n            defaultBranch: main\n            initialize: true\n");
    expect((await reconcile(cwd, "apply", "repos")).code).toBe(0);
    const log = (await mock.control.log()) as { method: string; path: string }[];
    expect(log.filter((e) => e.path.endsWith("/pushes"))).toEqual([]);
    expect(log.filter((e) => e.method !== "GET").every((e) => e.method === "PATCH")).toBe(true);
  });

  it("initialize without a default branch is refused at load", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        repos:\n          docs:\n            initialize: true\n");
    const r = await reconcile(cwd, "dry-run", "repos");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("initialize commits to the default branch");
  });

  it("creates a project and then its repositories in one apply", async () => {
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Fresh:\n        create: true\n        repos:\n          app: {}\n");
    const dry = await reconcile(cwd, "dry-run");
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("create project Fresh");
    expect(dry.stdout).toContain("create repo app");
    const applied = await reconcile(cwd, "apply");
    expect(applied.stderr).toBe("");
    expect(applied.code).toBe(0);
    expect((await reconcile(cwd, "dry-run")).stdout).not.toContain("to create");
  });
});
