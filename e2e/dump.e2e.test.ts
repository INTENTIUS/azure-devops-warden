/**
 * `dump` against the mock, through the built CLI. A project seeded with an
 * object of every kind each committed cycle manages, and with the cases dump
 * reports instead of writing, is dumped; reconciling the dump against the
 * same state plans nothing for every cycle that writes a dump. The run sends
 * only reads, writes no secret value and no id, and two runs are the same
 * bytes, in YAML and in TypeScript.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { CYCLE_REGISTRY } from "../src/cycles/registry.js";
import { loadGovernancePolicy } from "../src/config/load.js";
import { MOCK_API_VERSIONS } from "./mock-azure-devops/api-versions.mjs";
import { startMock, type MockSeed, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const SECRETS = ["s3cret-principal-key", "hunter2-variable-value"];
const BUSINESS_HOURS = { id: "445fde2f-6c39-441c-807f-8a59ff2e075f", name: "evaluateBusinessHours", version: "0.0.1" };
/** A task definition's id is part of a task check the policy declares in full, not an object's id. */
const TASK_DEFINITION = { id: "0b2b0b2b-0000-4000-8000-00000000abcd", name: "invokeRestApi", version: "1.0.0" };

/** Every committed cycle that writes a dump: the reconcile of the dump must say "no changes" for each. */
const DUMPED = Object.values(CYCLE_REGISTRY).filter((c) => c.dump !== undefined);

let mock: RunningMock;
beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` first`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});

/** A GET against the mock's API, as the warden sends it. */
async function api<T>(area: keyof typeof MOCK_API_VERSIONS, path: string, query: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${mock.url}/acme/${path}`);
  for (const [k, v] of Object.entries({ ...query, "api-version": MOCK_API_VERSIONS[area] })) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${mock.tokens.bearer}` } });
  if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
  return (await res.json()) as T;
}

async function identityId(name: string): Promise<string> {
  const r = await api<{ value: Array<{ id: string; providerDisplayName: string }> }>("identities", "_apis/identities", { searchFilter: "General", filterValue: name, queryMembership: "None" });
  return r.value[0].id;
}

async function definitionId(project: string, name: string, path = "\\"): Promise<number> {
  const r = await api<{ value: Array<{ id: number; name: string; path: string }> }>("buildDefinitions", `${project}/_apis/build/definitions`);
  return r.value.find((d) => d.name === name && d.path === path)!.id;
}

/** The seed: every kind of object a committed cycle manages, and the cases dump reports instead of writing. */
const SEED = {
  orgs: {
    acme: {
      identities: [
        { name: "Alice Smith", mail: "alice@acme.example" },
        { name: "Platform Team", group: true },
        { name: "Sam Lee", mail: "sam.one@acme.example" },
      ],
      agentPools: { "Self Hosted": { autoProvision: false, autoUpdate: false } },
      projects: {
        Platform: {
          description: "Platform services",
          repos: { api: {}, web: { defaultBranch: "refs/heads/trunk" }, legacy: { isDisabled: true, defaultBranch: "refs/heads/master" } },
          pipelines: [
            { name: "api-ci", repo: "api", defaultBranch: "refs/heads/main", yamlFilename: "/ci/api.yml" },
            { name: "deploy", path: "\\team-a" },
            { name: "deploy", path: "\\team-b" },
            { name: "nightly", path: "\\ops" },
            { name: "old-build", classic: true },
          ],
          pipelineSettings: { enforceJobAuthScope: true, statusBadgesArePrivate: true },
          queues: ["Self Hosted"],
          serviceEndpoints: {
            "azure-prod": {
              type: "azurerm",
              url: "https://management.azure.com/",
              description: "Production subscription",
              scheme: "ServicePrincipal",
              parameters: { tenantid: "tenant-one", serviceprincipalid: "principal-one", serviceprincipalkey: SECRETS[0] },
              data: { subscriptionId: "subscription-one", environment: "AzureCloud" },
              sharedWith: ["Data"],
            },
            "github-ro": { type: "github", url: "https://github.com", scheme: "Token", parameters: { AccessToken: "another-token-value" } },
          },
          variableGroups: {
            app: {
              description: "Application settings",
              variables: { LOG_LEVEL: { value: "info" }, API_KEY: { value: SECRETS[1], isSecret: true }, REGION: { value: "west", isReadOnly: true } },
            },
            vault: { type: "AzureKeyVault", providerData: { vault: "kv-one" }, variables: { dbPassword: { value: null } } },
          },
        },
        Data: { description: "Data pipelines", repos: { pipelines: {} } },
        Open: { visibility: "public" },
      },
    },
  },
} as unknown as MockSeed;

beforeEach(async () => {
  await mock.control.reset(SEED);
  const alice = await identityId("Alice Smith");
  const team = await identityId("Platform Team");
  const samOne = (await api<{ value: Array<{ id: string }> }>("identities", "_apis/identities", { searchFilter: "General", filterValue: "sam.one@acme.example", queryMembership: "None" })).value[0].id;
  const apiCi = await definitionId("Platform", "api-ci");
  const deployA = await definitionId("Platform", "deploy", "\\team-a");

  const policies = [
    { type: "Minimum number of reviewers", scope: [{ refName: "refs/heads/main", matchKind: "Exact" }], settings: { minimumApproverCount: 2, creatorVoteCounts: false, resetOnSourcePush: true } },
    { type: "Minimum number of reviewers", scope: [{ matchKind: "DefaultBranch" }], settings: { minimumApproverCount: 1 } },
    { type: "Comment requirements", scope: [{ refName: "refs/heads/release/", matchKind: "Prefix" }], isBlocking: false },
    { type: "Require a merge strategy", scope: [{ repo: "api", refName: "refs/heads/main", matchKind: "Exact" }], settings: { allowSquash: true, allowNoFastForward: false } },
    { type: "Build", scope: [{ repo: "api", refName: "refs/heads/main", matchKind: "Exact" }], settings: { buildDefinitionId: apiCi, displayName: "CI", validDuration: 720, queueOnSourceUpdateOnly: true, manualQueueOnly: false, filenamePatterns: ["/src/*"] } },
    { type: "Build", scope: [{ repo: "api", refName: "refs/heads/main", matchKind: "Exact" }], settings: { buildDefinitionId: apiCi, displayName: "Docs", validDuration: 0, filenamePatterns: ["/docs/*", "!/docs/old/*"] } },
    { type: "Build", scope: [{ repo: "web", refName: "refs/heads/trunk", matchKind: "Exact" }], settings: { buildDefinitionId: deployA, displayName: "Deploy" } },
    { type: "Status", scope: [{ refName: "refs/heads/main", matchKind: "Exact" }], settings: { statusGenre: "security", statusName: "scan", invalidateOnSourceUpdate: true } },
    { type: "Required reviewers", scope: [{ refName: "refs/heads/main", matchKind: "Exact" }], settings: { requiredReviewerIds: [alice], minimumApproverCount: 1, filenamePatterns: ["/src/*"], message: "Owners review source" } },
    { type: "Required reviewers", scope: [{ refName: "refs/heads/main", matchKind: "Exact" }], settings: { requiredReviewerIds: [team], minimumApproverCount: 1, filenamePatterns: ["/docs/*"] } },
    { type: "File size restriction", scope: [{}], settings: { maximumGitBlobSizeInBytes: 10485760, useUncompressedSize: false } },
    { type: "Path Length restriction", scope: [{ repo: "web" }], settings: { maxPathLength: 248 } },
    { type: "Reserved names restriction", scope: [{}] },
    // Reported, not written: a duplicate pair, a multi-scope configuration, an enterprise managed one, and a reviewer the service does not know.
    { type: "Work item linking", scope: [{ refName: "refs/heads/dup", matchKind: "Exact" }] },
    { type: "Work item linking", scope: [{ refName: "refs/heads/dup", matchKind: "Exact" }] },
    { type: "Comment requirements", scope: [{ refName: "refs/heads/a", matchKind: "Exact" }, { refName: "refs/heads/b", matchKind: "Exact" }] },
    { type: "Minimum number of reviewers", scope: [{ refName: "refs/heads/locked", matchKind: "Exact" }], settings: { minimumApproverCount: 3 }, isEnterpriseManaged: true },
    { type: "Required reviewers", scope: [{ refName: "refs/heads/ops", matchKind: "Exact" }], settings: { requiredReviewerIds: ["0dead0be-0000-4000-8000-000000000001"] } },
    { type: "Required reviewers", scope: [{ refName: "refs/heads/sam", matchKind: "Exact" }], settings: { requiredReviewerIds: [samOne] } },
  ];
  for (const create of policies) await mock.control.change({ area: "policies", org: "acme", project: "Platform", create });

  await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", create: { description: "Production" } });
  await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "staging", create: {} });
  const checks = [
    { type: "approval", timeout: 1440, settings: { approvers: [{ id: alice, displayName: null }, { id: team, displayName: null }], minRequiredApprovers: 1, instructions: "Check the dashboards", executionOrder: "anyOrder" } },
    { type: "task", timeout: 60, settings: { displayName: "Business Hours", definitionRef: BUSINESS_HOURS, inputs: { businessDays: "Monday,Tuesday,Wednesday", timeZone: "UTC", startTime: "09:00", endTime: "17:00" }, retryInterval: 5 } },
    { type: "task", timeout: 30, settings: { displayName: "Change ticket", definitionRef: TASK_DEFINITION, inputs: { url: "https://tickets.example/check" }, retryInterval: 10 } },
    { type: { id: "11111111-2222-4333-8444-555555555555", name: "Exclusive Lock" }, settings: {} },
  ];
  const permit = (type: string, resource: string, set: object) => mock.control.change({ area: "pipelinePermissions", org: "acme", project: "Platform", type, resource, set });
  await permit("endpoint", "azure-prod", { allPipelines: true });
  await permit("variablegroup", "app", { pipelines: ["api-ci", "deploy"] });
  await permit("variablegroup", "vault", { allPipelines: true });
  await permit("repository", "web", { allPipelines: true });
  await permit("repository", "api", { pipelines: ["api-ci"] });
  await permit("queue", "Self Hosted", { pipelines: [] });
  for (const addCheck of checks) await mock.control.change({ area: "environments", org: "acme", project: "Platform", environment: "prod", addCheck });
});

function workdir(): string {
  return mkdtempSync(join(tmpdir(), "adw-dump-"));
}

async function cli(cwd: string, args: string[]) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args, "--org", "acme", "--token-env", "AZDO_TOKEN"], { env, cwd, maxBuffer: 1 << 24 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const dump = (cwd: string, ...extra: string[]) => cli(cwd, ["dump", "--project", "Platform,Data,Open", ...extra]);
const dryRun = (cwd: string, config: string) => cli(cwd, ["reconcile", "--config", config, "--mode", "dry-run"]);

/** Every summary line of a run says "no changes", and every dumped cycle has one in each scope of its kind. */
function expectEmptyPlan(stdout: string): void {
  expect(stdout).not.toMatch(/to create|to update|to delete/);
  for (const c of DUMPED) {
    const scopes = c.scopeKind === "org" ? ["org:acme"] : ["project:acme/Platform"];
    for (const s of scopes) expect(stdout, `${s} ${c.name}`).toContain(`${s} ${c.name}: no changes`);
  }
}

describe("dump", () => {
  it("covers every registered cycle", () => {
    expect(DUMPED.map((c) => c.name).sort()).toEqual(Object.keys(CYCLE_REGISTRY).sort());
  });

  it("covers every committed cycle that has a dump", () => {
    expect(DUMPED.map((c) => c.name).sort()).toEqual(
      ["agent-pools", "agent-queues", "branch-policies", "environments", "pipeline-permissions", "pipeline-settings", "pipelines", "projects", "repo-policies", "repos", "service-connections", "variable-groups"].sort(),
    );
  });

  it("writes a policy that reconciles to an empty plan, sending only reads", async () => {
    const cwd = workdir();
    await mock.control.clearLog();
    const out = await dump(cwd, "--out", "governance.yml");
    expect(out.stderr).toMatch(/dump left \d+ items out/);
    expect(out.stderr).not.toContain("does not write a dump");
    expect(out.code).toBe(0);
    expect(out.stdout).toBe("wrote governance.yml\n");

    const log = (await mock.control.log()) as Array<{ method: string; path: string }>;
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((e) => e.method !== "GET")).toEqual([]);

    const text = readFileSync(join(cwd, "governance.yml"), "utf-8");
    for (const s of SECRETS) expect(text).not.toContain(s);
    expect(text).not.toContain("another-token-value");
    expect(text.replaceAll(TASK_DEFINITION.id, "")).not.toMatch(GUID);
    expect(text).not.toMatch(/^\s*owned:/m);

    // What was read and left out is named in the comments.
    expect(text).toMatch(/^# .*configuration \d+ \(Comment requirements\) has 2 scope entries/m);
    expect(text).toMatch(/^# .*2 live configurations \(ids \d+, \d+\) have the same key/m);
    expect(text).toMatch(/^# .*enterprise managed \(id \d+\)/m);
    expect(text).toMatch(/^# .*branch-policies: \*\/required-reviewers on refs\/heads\/ops \(id \d+\) is not written: 1 reviewer has no name/m);
    expect(text).toMatch(/^# .*variable group vault has type 'AzureKeyVault'/m);
    expect(text).toMatch(/^# .*project Open is public/m);
    expect(text).toMatch(/^# .*hosted agent pool Azure Pipelines/m);
    expect(text).toMatch(/^# .*check 'Exclusive Lock' is of a type the warden does not manage/m);
    expect(text).toMatch(/^# .*classic pipeline old-build: the warden writes only YAML pipelines/m);

    // The written fields.
    const { config } = await loadGovernancePolicy(join(cwd, "governance.yml"));
    const p = config.orgs!.acme.projects!.Platform;
    expect(config.orgs!.acme.owned).toBeUndefined();
    expect(config.orgs!.acme.agentPools!["Self Hosted"]).toEqual({ autoProvision: false, autoUpdate: false });
    expect(config.orgs!.acme.agentPools!["Azure Pipelines"]).toBeUndefined();
    expect(p.repos!.legacy).toMatchObject({ archived: true, defaultBranch: "master" });
    expect(p.repos!.web.defaultBranch).toBe("trunk");
    expect(p.pipelines).toEqual({
      "api-ci": { repository: "api", branch: "main", yamlPath: "/ci/api.yml" },
      "\\team-a\\deploy": { yamlPath: "/azure-pipelines.yml" },
      "\\team-b\\deploy": { yamlPath: "/azure-pipelines.yml" },
      nightly: { folder: "\\ops", yamlPath: "/azure-pipelines.yml" },
    });
    expect(p.pipelineSettings).toMatchObject({ enforceJobAuthScope: true, statusBadgesArePrivate: true });
    expect(p.agentQueues).toEqual({ "Self Hosted": { pipelines: [] } });
    expect(p.serviceConnections!["azure-prod"]).toEqual({
      type: "azurerm",
      url: "https://management.azure.com/",
      description: "Production subscription",
      authorization: { scheme: "ServicePrincipal", parameters: { serviceprincipalid: "principal-one", tenantid: "tenant-one" } },
      secretParameters: ["serviceprincipalkey"],
      data: { environment: "AzureCloud", subscriptionId: "subscription-one" },
      sharedWith: ["Data"],
      pipelines: "all",
    });
    expect(p.serviceConnections!["github-ro"].secretParameters).toEqual(["AccessToken"]);
    expect(config.orgs!.acme.projects!.Data.serviceConnections!["azure-prod"].sharedWith).toEqual(["Platform"]);
    expect(p.variableGroups).toEqual({
      app: { description: "Application settings", pipelines: ["\\team-a\\deploy", "api-ci"], variables: { API_KEY: { secret: true }, LOG_LEVEL: { value: "info" }, REGION: { value: "west", isReadOnly: true } } },
    });
    expect(p.environments!.prod.checks!.approval).toEqual({ approvers: ["Alice Smith", "Platform Team"], minRequiredApprovers: 1, instructions: "Check the dashboards", executionOrder: "anyOrder", timeout: 1440 });
    expect(p.environments!.prod.checks!.businessHours).toEqual({ businessDays: ["Monday", "Tuesday", "Wednesday"], timeZone: "UTC", startTime: "09:00", endTime: "17:00", timeout: 60, retryInterval: 5 });
    expect(p.environments!.prod.checks!.tasks).toEqual([{ displayName: "Change ticket", definitionRef: TASK_DEFINITION, inputs: { url: "https://tickets.example/check" }, retryInterval: 10, timeout: 30 }]);
    expect(p.repos!.web.branchPolicies).toEqual([{ type: "build-validation", refName: "trunk", pipeline: "\\team-a\\deploy", displayName: "Deploy", isEnabled: true, isBlocking: true }]);
    expect(p.repos!.api.branchPolicies!.filter((b) => b.type === "build-validation").map((b) => b.pathFilters)).toEqual([["/docs/*", "!/docs/old/*"], ["/src/*"]]);
    expect(p.branchPolicies!.filter((b) => b.type === "required-reviewers").map((b) => b.reviewers)).toEqual([["Platform Team"], ["Alice Smith"], ["Sam Lee"]]);
    expect(p.branchPolicies!.find((b) => b.matchKind === "defaultBranch")).toEqual({ type: "minimum-reviewers", matchKind: "defaultBranch", minimumApproverCount: 1, isEnabled: true, isBlocking: true });
    expect(p.repoPolicies!.map((r) => r.type).sort()).toEqual(["maximum-file-size", "reserved-names"]);
    expect(p.repos!.web.repoPolicies).toEqual([{ type: "path-length", maxPathLength: 248, isEnabled: true, isBlocking: true }]);

    expect(p.serviceConnections!["azure-prod"].pipelines).toBe("all");
    expect(p.serviceConnections!["github-ro"].pipelines).toEqual([]);
    expect(p.variableGroups!.app.pipelines).toEqual(["\\team-a\\deploy", "api-ci"]);
    expect(p.variableGroups!.vault).toBeUndefined();
    expect(p.environments!.prod.pipelines).toEqual([]);
    expect(p.repos!.web.pipelines).toBe("all");
    expect(p.repos!.api.pipelines).toEqual(["api-ci"]);
    expect(p.agentQueues!["Self Hosted"].pipelines).toEqual([]);
    expect(text).not.toMatch(/Azure Pipelines:\s*\n\s*pipelines/);

    await mock.control.clearLog();
    const plan = await dryRun(cwd, "governance.yml");
    expect(plan.stderr).toBe("");
    expect(plan.code).toBe(0);
    expectEmptyPlan(plan.stdout);
  });

  it("writes the same bytes twice, and to stdout alone without --out", async () => {
    const cwd = workdir();
    const one = await dump(cwd, "--out", "a.yml");
    const two = await dump(cwd, "--out", "a2.yml");
    expect(one.code).toBe(0);
    expect(two.code).toBe(0);
    expect(readFileSync(join(cwd, "a2.yml"), "utf-8")).toBe(readFileSync(join(cwd, "a.yml"), "utf-8"));
    const piped = await dump(cwd);
    expect(piped.code).toBe(0);
    expect(piped.stdout).toBe(readFileSync(join(cwd, "a.yml"), "utf-8"));
  });

  it("--format ts writes a module that satisfies GovernanceConfig, folds, and reconciles to an empty plan", async () => {
    const cwd = workdir();
    const out = await dump(cwd, "--format", "ts", "--out", "governance.ts");
    expect(out.code).toBe(0);
    const text = readFileSync(join(cwd, "governance.ts"), "utf-8");
    expect(text).toContain('import type { GovernanceConfig } from "@intentius/azure-devops-warden";');
    expect(text).toMatch(/\} satisfies GovernanceConfig;\n$/);
    for (const s of SECRETS) expect(text).not.toContain(s);
    const folded = await loadGovernancePolicy(join(cwd, "governance.ts"), "fold");
    const yml = await dump(cwd, "--out", "governance.yml");
    expect(yml.code).toBe(0);
    expect(folded.config).toEqual((await loadGovernancePolicy(join(cwd, "governance.yml"))).config);

    const plan = await dryRun(cwd, "governance.ts");
    expect(plan.stderr).toBe("");
    expect(plan.code).toBe(0);
    expectEmptyPlan(plan.stdout);
  });

  it("exits 2 for an unknown project or cycle and sends nothing for a bad flag", async () => {
    const cwd = workdir();
    const unknown = await cli(cwd, ["dump", "--project", "Nope"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unknown project: Nope");
    expect(unknown.stdout).toBe("");
    await mock.control.clearLog();
    const badCycle = await cli(cwd, ["dump", "--project", "Platform", "--cycles", "nope"]);
    expect(badCycle.code).toBe(2);
    const noProject = await cli(cwd, ["dump"]);
    expect(noProject.code).toBe(2);
    expect(noProject.stderr).toContain("--project is required");
    expect(await mock.control.log()).toEqual([]);
  });

  it("--cycles writes only those cycles' sections", async () => {
    const cwd = workdir();
    const out = await cli(cwd, ["dump", "--project", "Platform", "--cycles", "repos,variable-groups"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("repos:");
    expect(out.stdout).toContain("variableGroups:");
    expect(out.stdout).not.toContain("branchPolicies:");
    expect(out.stdout).not.toContain("agentPools:");
  });
});
