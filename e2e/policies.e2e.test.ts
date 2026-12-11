/**
 * The `branch-policies` and `repo-policies` cycles against the mock, through
 * the built CLI: dry run shows the plan, apply makes it, a second dry run is
 * empty, an out-of-band change shows as drift and the next apply corrects it,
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
import { readPolicyTypes } from "./scenarios.js";
import { createClient } from "../src/auth/client.js";
import { createRequestBudget } from "../src/auth/budget.js";
import { Secret } from "../src/auth/secret.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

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
  await mock.control.seed({
    orgs: {
      acme: {
        identities: [{ name: "Alice Smith", mail: "alice@acme.example" }, { name: "Platform Team", group: true }],
        projects: {
          Platform: {
            pipelines: [{ name: "api-ci" }],
            policies: [
              { type: "Work item linking", scope: [{ refName: "refs/heads/main", matchKind: "exact" }] },
              { type: "Reserved names restriction", scope: [{}] },
            ],
          },
        },
      },
    },
  });
});

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-policies-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function reconcile(cwd: string, mode: "dry-run" | "apply", cycles: string) {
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

const branchPolicy = (owned: boolean) => `
orgs:
  acme:
    ${owned ? "owned: [branch-policy]" : ""}
    projects:
      Platform:
        branchPolicies:
          - { type: minimum-reviewers, refName: main, minimumApproverCount: 2, creatorVoteCounts: false }
          - { type: required-reviewers, refName: main, reviewers: [alice@acme.example], pathFilters: [/src/*], message: Owners review source }
          - { type: required-reviewers, refName: main, reviewers: [Platform Team], pathFilters: [/docs/*] }
        repos:
          api:
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: api-ci, displayName: CI, validDuration: 720 }
              - { type: merge-strategy, refName: main, allowSquash: true, allowNoFastForward: false }
`;

const P = "project:acme/Platform branch-policies";

describe("branch-policies cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(branchPolicy(false));
    const plan = await reconcile(cwd, "dry-run", "branch-policies");
    expect(plan.stderr).toBe("");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain(`${P}: 5 to create, 0 to update, 0 to delete`);
    expect(plan.stdout).toContain(`${P}: create branch-policy */minimum-reviewers:refs/heads/main minimumApproverCount: 2`);
    expect(plan.stdout).toContain(`${P}: create branch-policy */required-reviewers:refs/heads/main:paths=/src/* reviewers: ["alice@acme.example"]`);
    expect(plan.stdout).toContain(`${P}: create branch-policy api/build-validation:refs/heads/main:api-ci pipeline: "api-ci"`);
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    const applied = await reconcile(cwd, "apply", "branch-policies");
    expect(applied.stderr).toBe("");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(`${P}: applied 5, failed 0`);

    const again = await reconcile(cwd, "dry-run", "branch-policies");
    expect(again.code).toBe(0);
    expect(again.stdout).toContain(`${P}: no changes`);

    await mock.control.change({ area: "policies", org: "acme", project: "Platform", type: "Minimum number of reviewers", set: { settings: { minimumApproverCount: 1 } } });
    await mock.control.change({ area: "policies", org: "acme", project: "Platform", type: "Build", repo: "api", set: { isEnabled: false } });
    const drift = await reconcile(cwd, "dry-run", "branch-policies");
    expect(drift.stdout).toContain(`${P}: update branch-policy */minimum-reviewers:refs/heads/main minimumApproverCount: 1 -> 2`);
    // isEnabled is not declared on the build policy, so turning it off is not drift.
    expect(drift.stdout).toContain(`${P}: 0 to create, 1 to update, 0 to delete`);

    await mock.control.clearLog();
    const fixed = await reconcile(cwd, "apply", "branch-policies");
    expect(fixed.code).toBe(0);
    const log = (await mock.control.log()) as Array<{ method: string; path: string; body?: { settings?: { scope?: unknown } } }>;
    const writes = log.filter((e) => e.method !== "GET");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "PUT", body: { settings: { minimumApproverCount: 2, scope: [{ repositoryId: null, refName: "refs/heads/main", matchKind: "Exact" }] } } });
    expect(log.filter((e) => e.path.endsWith("/policy/types"))).toHaveLength(1);
    expect((await reconcile(cwd, "dry-run", "branch-policies")).stdout).toContain(`${P}: no changes`);
  });

  it("deletes an undeclared configuration only with owned", async () => {
    const without = await reconcile(policyDir(branchPolicy(false)), "dry-run", "branch-policies");
    expect(without.stdout).not.toContain("delete branch-policy");

    const cwd = policyDir(branchPolicy(true));
    const plan = await reconcile(cwd, "dry-run", "branch-policies");
    expect(plan.stdout).toContain(`${P}: delete branch-policy */work-item-linking:refs/heads/main`);
    // One delete of one live configuration is over the removal cap of 0.25.
    const blocked = await reconcile(cwd, "apply", "branch-policies");
    expect(blocked.code).toBe(1);
  });

  it("a pipeline the project does not have is an error naming it, exit 2, and the other configurations still apply", async () => {
    const cwd = policyDir(`
orgs:
  acme:
    projects:
      Platform:
        branchPolicies:
          - { type: comment-resolution, refName: main }
        repos:
          api:
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: ghost }
`);
    const r = await reconcile(cwd, "apply", "branch-policies");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("pipeline 'ghost' was not found in project 'Platform'");
    expect(r.stdout).toContain(`${P}: applied 1, failed 0`);
  });

  it("two declared entries with the same key exit 2 at load, naming both", async () => {
    const cwd = policyDir(`
orgs:
  acme:
    projects:
      Platform:
        branchPolicies:
          - { type: minimum-reviewers, refName: main }
          - { type: minimum-reviewers, refName: refs/heads/main, minimumApproverCount: 3 }
`);
    const r = await reconcile(cwd, "dry-run", "branch-policies");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("orgs.acme.projects.Platform.branchPolicies[1]: has the same key as orgs.acme.projects.Platform.branchPolicies[0]");
  });
});

const repoPolicy = (owned: boolean) => `
orgs:
  acme:
    ${owned ? "owned: [repo-policy]" : ""}
    projects:
      Platform:
        repoPolicies:
          - { type: maximum-file-size, maximumGitBlobSizeInBytes: 10485760, useUncompressedSize: false }
          - { type: path-length, maxPathLength: 248 }
          - { type: reserved-names }
        repos:
          api:
            repoPolicies:
              - { type: case-enforcement, enforceConsistentCase: true }
`;
const R = "project:acme/Platform repo-policies";

describe("repo-policies cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(repoPolicy(false));
    const plan = await reconcile(cwd, "dry-run", "repo-policies");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain(`${R}: 3 to create, 0 to update, 0 to delete`);
    expect(plan.stdout).toContain(`${R}: create repo-policy api/case-enforcement enforceConsistentCase: true`);
    expect(plan.stdout + plan.stderr).not.toMatch(GUID);

    const applied = await reconcile(cwd, "apply", "repo-policies");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain(`${R}: applied 3, failed 0`);
    expect((await reconcile(cwd, "dry-run", "repo-policies")).stdout).toContain(`${R}: no changes`);

    await mock.control.change({ area: "policies", org: "acme", project: "Platform", type: "Path Length restriction", set: { settings: { maxPathLength: 400 } } });
    const drift = await reconcile(cwd, "dry-run", "repo-policies");
    expect(drift.stdout).toContain(`${R}: update repo-policy */path-length maxPathLength: 400 -> 248`);
    expect((await reconcile(cwd, "apply", "repo-policies")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run", "repo-policies")).stdout).toContain(`${R}: no changes`);
  });

  it("reads a settings key the service spells with a capital", async () => {
    await mock.control.change({
      area: "policies",
      org: "acme",
      project: "Platform",
      create: { type: "File size restriction", scope: [{}], settings: { MaximumGitBlobSizeInBytes: 10485760, useUncompressedSize: false } },
    });
    const r = await reconcile(policyDir(repoPolicy(false)), "dry-run", "repo-policies");
    expect(r.stdout).not.toContain("maximum-file-size");
  });

  it("deletes an undeclared configuration only with owned", async () => {
    const policy = `
orgs:
  acme:
    OWNED
    projects:
      Platform:
        repoPolicies:
          - { type: path-length, maxPathLength: 248 }
`;
    expect((await reconcile(policyDir(policy.replace("OWNED", "")), "dry-run", "repo-policies")).stdout).not.toContain("delete repo-policy");
    const cwd = policyDir(policy.replace("OWNED", "owned: [repo-policy]"));
    const plan = await reconcile(cwd, "dry-run", "repo-policies");
    expect(plan.stdout).toContain(`${R}: delete repo-policy */reserved-names`);
    const applied = await reconcile(cwd, "apply", "repo-policies");
    expect(applied.code).toBe(1); // one of one live configuration is over the removal cap
    const forced = await run(process.execPath, [CLI, "reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--mode", "apply", "--cycles", "repo-policies", "--allow-guardrail-override"], {
      env: { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url },
      cwd,
    });
    expect(forced.stdout).toContain(`${R}: applied 2, failed 0`);
    expect((await reconcile(cwd, "dry-run", "repo-policies")).stdout).toContain(`${R}: no changes`);
  });
});

describe("the policy types scenario", () => {
  it("finds all eleven types in the mock's policy/types, as the live suite does in a real organization", async () => {
    const client = createClient({ organization: "acme", auth: "bearer", token: new Secret(mock.tokens.bearer), apiUrl: mock.url });
    expect(await readPolicyTypes(client, createRequestBudget(5), "Platform")).toHaveLength(11);
  });
});
