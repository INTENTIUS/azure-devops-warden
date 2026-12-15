/**
 * Read-only scenarios that run the same way against the mock and against a
 * real organization (e2e/live). Each takes a client and a budget and returns
 * what it found, so the suite that calls it decides what to assert.
 *
 * The cycle issues add scenarios here as they add cycles.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "../src/auth/client.js";

export interface ProjectSummary {
  id: string;
  name: string;
}
export interface RepoSummary {
  id: string;
  name: string;
  defaultBranch?: string;
}

/** List the organization's projects. */
export async function listProjects(client: AzureDevOpsClient, budget: RateBudget): Promise<ProjectSummary[]> {
  return client.list<ProjectSummary>("projects", "_apis/projects", budget);
}

/** Resolve a project's id by name and list its repositories. */
export async function listRepos(client: AzureDevOpsClient, budget: RateBudget, project: string): Promise<{ projectId: string; repos: RepoSummary[] }> {
  const projectId = await client.projectId(project, budget);
  const repos = await client.list<RepoSummary>("repositories", projectPath(project, "_apis/git/repositories"), budget);
  return { projectId, repos };
}

/** Read a project's pipeline settings: the booleans of `build/generalsettings`. */
export async function readPipelineSettings(client: AzureDevOpsClient, budget: RateBudget, project: string): Promise<Record<string, boolean>> {
  return client.get<Record<string, boolean>>("buildGeneralSettings", projectPath(project, "_apis/build/generalsettings"), budget);
}

/**
 * The policy types the `branch-policies` and `repo-policies` cycles find in
 * the project's `policy/types`, by the names the policy gives them. A type
 * missing here is one the organization does not offer under the display name
 * the cycles look for.
 */
export async function readPolicyTypes(client: AzureDevOpsClient, budget: RateBudget, project: string): Promise<string[]> {
  const { policyTypeIds } = await import("../src/cycles/_policies.js");
  return [...(await policyTypeIds(client, project, budget)).keys()].sort();
}

// ---------------------------------------------------------------------------
// The cycle scenarios, run against the mock and against a real organization
// ---------------------------------------------------------------------------
//
// One set of scenarios, two targets. A scenario declares a policy, runs the
// built CLI in dry-run and in apply, changes the object behind the warden's
// back with a plain REST call, and reads the object back with another. The
// mock suite (`e2e/scenarios.e2e.test.ts`) and the live suite
// (`e2e/live/live.e2e.test.ts`) build a `Target` and call `defineScenarios`.
//
// Everything a scenario creates carries `target.prefix`. Cleanup and every
// `owned` delete check the prefix first, so nothing else in the project is
// touched. The REST calls use the api-version table of the mock, which is
// copied from the REST reference.

import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TYPE_DISPLAY_NAMES } from "../src/cycles/_policies.js";
import { MOCK_API_VERSIONS } from "./mock-azure-devops/api-versions.mjs";

const run = promisify(execFile);

/** A REST answer. `body` is undefined when the answer is not JSON (a sign-in page, an empty 204). */
export interface RestResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  text: string;
  headers: Headers;
}

export interface RestOptions {
  version?: string;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  /** Send this Authorization header instead of the target's. */
  authorization?: string;
  /** Ask for a 401 instead of a redirect to the sign-in page (what the warden's client does). Default true. */
  suppressRedirect?: boolean;
}

/** What a scenario needs from a fixture it did not create through the warden. */
export interface Fixtures {
  /** An empty repository. */
  emptyRepo(name: string): Promise<{ id: string }>;
  /** A repository with a commit on `main` and a build pipeline of this name that runs from it. */
  repoWithPipeline(repo: string, pipeline: string): Promise<{ repoId: string; pipelineId: number }>;
  /** An organization agent pool that provisions no queue by itself. */
  pool(name: string): Promise<{ id: number }>;
}

export interface Target {
  kind: "mock" | "live";
  org: string;
  /** The one project the scenarios touch. */
  project: string;
  /** Starts the name of everything a scenario creates; unique to this run. */
  prefix: string;
  /** `https://dev.azure.com` or the mock's URL. */
  baseUrl: string;
  /** The Authorization header value. */
  authorization: string;
  /**
   * How long to wait after a write before the next read, in milliseconds. The
   * real service can answer a read with the old values for a second or two
   * after a write; the mock has no such lag.
   */
  settleMs?: number;
  /** The built CLI, `dist/cli.js`. */
  cli: string;
  /** Environment for the CLI: `AZDO_TOKEN` and, for the mock, the API url. */
  cliEnv: Record<string, string>;
  /** Connection flags for the CLI after `--org` and `--token-env`, such as `--auth bearer`. */
  cliArgs: string[];
  fixtures: Fixtures;
}

/** Waits out the read lag that follows a write on the real service. */
async function settle(t: Target): Promise<void> {
  if (t.settleMs !== undefined && t.settleMs > 0) await new Promise((r) => setTimeout(r, t.settleMs));
}

export async function rest(t: Target, method: string, path: string, o: RestOptions = {}): Promise<RestResult> {
  const url = new URL(`${t.baseUrl}/${t.org}/${path}`);
  if (o.version !== "none") url.searchParams.set("api-version", o.version ?? "7.1");
  for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { Authorization: o.authorization ?? t.authorization, Accept: "application/json" };
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  if (o.suppressRedirect !== false) headers["X-TFS-FedAuthRedirect"] = "Suppress";
  const res = await fetch(url, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body), redirect: "manual" });
  const text = await res.text();
  if (method !== "GET") await settle(t);
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: res.status, body, text, headers: res.headers };
}

async function ok(t: Target, method: string, path: string, o: RestOptions = {}): Promise<RestResult> {
  const r = await rest(t, method, path, o);
  if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${path} returned ${r.status}: ${r.text.slice(0, 400)}`);
  return r;
}

/** Every item of a list, following the continuation token. */
async function all<T = Record<string, any>>(t: Target, path: string, o: RestOptions = {}): Promise<T[]> {
  const out: T[] = [];
  let token: string | null = null;
  do {
    const r = await ok(t, "GET", path, { ...o, query: { ...(o.query ?? {}), ...(token === null ? {} : { continuationToken: token }) } });
    out.push(...((Array.isArray(r.body) ? r.body : (r.body?.value ?? [])) as T[]));
    token = r.headers.get("x-ms-continuationtoken");
  } while (token !== null && token !== "");
  return out;
}

const V = MOCK_API_VERSIONS;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  all: string;
}

type Section = Record<string, unknown>;

/** The policy for the target's one project: `sections` are its project sections. */
export function policyFor(t: Target, sections: Section, opts: { owned?: string[]; agentPools?: Section } = {}): Section {
  return { orgs: { [t.org]: { ...(opts.owned ? { owned: opts.owned } : {}), ...(opts.agentPools ? { agentPools: opts.agentPools } : {}), projects: { [t.project]: sections } } } };
}

/** Run `reconcile` from the built CLI on a policy, in a fresh directory. */
export async function reconcile(
  t: Target,
  policy: Section,
  mode: "dry-run" | "apply",
  cycles: string,
  o: { env?: Record<string, string>; flags?: string[] } = {},
): Promise<CliResult> {
  // A scenario never declares another project or organization than the target's.
  const orgs = Object.keys(policy.orgs as object);
  if (orgs.length !== 1 || orgs[0] !== t.org) throw new Error(`the policy names organizations ${orgs.join(", ")}; the target is ${t.org}`);
  const projects = Object.keys((policy.orgs as Record<string, { projects: object }>)[t.org].projects);
  if (projects.length !== 1 || projects[0] !== t.project) throw new Error(`the policy names projects ${projects.join(", ")}; the target is ${t.project}`);
  const dir = mkdtempSync(join(tmpdir(), "adw-scenario-"));
  const file = join(dir, "governance.yml");
  writeFileSync(file, JSON.stringify(policy, null, 2));
  const env = { PATH: process.env.PATH ?? "", ...t.cliEnv, ...(o.env ?? {}) };
  const args = [t.cli, "reconcile", "--config", file, "--org", t.org, "--token-env", "AZDO_TOKEN", ...t.cliArgs, "--mode", mode, "--cycles", cycles, ...(o.flags ?? [])];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd: dir, maxBuffer: 1 << 24 });
    return { code: 0, stdout, stderr, all: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", all: (e.stdout ?? "") + (e.stderr ?? "") };
  } finally {
    if (mode === "apply") await settle(t);
  }
}

const scopeOf = (t: Target): string => `project:${t.org}/${t.project}`;
const upperEnv = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/** Every cycle of `cycles` says "no changes" in the target's project. */
function expectNoChanges(t: Target, r: CliResult, cycles: string): void {
  expect(r.stderr, "stderr").not.toMatch(/error/i);
  expect(r.code, r.all).toBe(0);
  for (const c of cycles.split(",")) expect(r.stdout, `${c} has nothing to change`).toContain(`${scopeOf(t)} ${c}: no changes`);
}

const lowerEq = (a: unknown, b: string): boolean => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const ours = (t: Target, name: unknown): boolean => typeof name === "string" && name.startsWith(`${t.prefix}-`);

// --- reads and writes behind the warden's back -------------------------------

type Rec = Record<string, any>;
const projectIdOf = async (t: Target): Promise<string> => (await ok(t, "GET", `_apis/projects/${encodeURIComponent(t.project)}`, { version: V.projects })).body.id;
const repoList = (t: Target) => all<Rec>(t, `${t.project}/_apis/git/repositories`, { version: V.repositories });
const endpointList = (t: Target) => all<Rec>(t, `${t.project}/_apis/serviceendpoint/endpoints`, { version: V.serviceEndpoints });
const groupList = (t: Target) => all<Rec>(t, `${t.project}/_apis/distributedtask/variablegroups`, { version: V.variableGroups });
const envList = (t: Target) => all<Rec>(t, `${t.project}/_apis/distributedtask/environments`, { version: V.environments });
const queueList = (t: Target) => all<Rec>(t, `${t.project}/_apis/distributedtask/queues`, { version: V.agentQueues });
const poolList = (t: Target) => all<Rec>(t, `_apis/distributedtask/pools`, { version: V.agentPools });
const policyList = (t: Target) => all<Rec>(t, `${t.project}/_apis/policy/configurations`, { version: V.policyConfigurations });
const pipelineList = (t: Target, full = false) =>
  all<Rec>(t, `${t.project}/_apis/build/definitions`, { version: V.buildDefinitions, query: full ? { includeAllProperties: true } : {} });
const checksOf = async (t: Target, envId: number): Promise<Rec[]> =>
  all<Rec>(t, `${t.project}/_apis/pipelines/checks/configurations`, { version: V.checkConfigurations, query: { resourceType: "environment", resourceId: String(envId), $expand: "settings" } });

const named = <T extends Rec>(list: T[], name: string): T | undefined => list.find((x) => lowerEq(x.name, name));

async function setPermission(t: Target, apiType: string, id: string | number, body: unknown): Promise<RestResult> {
  return ok(t, "PATCH", `${t.project}/_apis/pipelines/pipelinepermissions/${apiType}/${encodeURIComponent(String(id))}`, { version: V.pipelinePermissions, body });
}
async function getPermission(t: Target, apiType: string, id: string | number): Promise<RestResult> {
  return rest(t, "GET", `${t.project}/_apis/pipelines/pipelinepermissions/${apiType}/${encodeURIComponent(String(id))}`, { version: V.pipelinePermissions });
}

/**
 * The preflight of every apply that can delete: each live object of `type` in
 * the project must carry the run prefix, or be one the cycle never removes.
 * Throws naming the others, before anything is written.
 */
async function assertOnlyOurs(t: Target, type: "service-connection" | "variable-group" | "environment" | "agent-queue" | "pipeline"): Promise<void> {
  let foreign: string[];
  // A classic pipeline is never deleted, so only YAML pipelines (process type 2) count.
  if (type === "pipeline") foreign = (await pipelineList(t, true)).filter((d) => d.process?.type === 2 && !ours(t, d.name)).map((d) => d.name);
  else if (type === "service-connection") foreign = (await endpointList(t)).filter((e) => !ours(t, e.name)).map((e) => e.name);
  else if (type === "variable-group") foreign = (await groupList(t)).filter((g) => (g.type ?? "Vsts") === "Vsts" && !ours(t, g.name)).map((g) => g.name);
  else if (type === "environment") foreign = (await envList(t)).filter((e) => !ours(t, e.name)).map((e) => e.name);
  else {
    const auto = new Set((await poolList(t)).filter((p) => p.autoProvision === true).map((p) => String(p.name).toLowerCase()));
    foreign = (await queueList(t))
      .filter((q) => !(q.pool?.isHosted === true || auto.has(String(q.pool?.name ?? q.name).toLowerCase())) && !ours(t, q.pool?.name ?? q.name))
      .map((q) => q.name);
  }
  if (foreign.length > 0) throw new Error(`refusing to apply a delete of ${type}: the project holds ${foreign.join(", ")}, which this run did not create`);
}

// --- cleanup -------------------------------------------------------------------

/** Delete what the run created, found by prefix, and report what could not be deleted. */
export async function cleanup(t: Target, keepPolicies: ReadonlySet<number>, restore: () => Promise<void>): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (err) {
      problems.push(`${what}: ${(err as Error).message}`);
    }
  };
  const del = async (path: string, version: string, query: Record<string, string> = {}) => {
    const r = await rest(t, "DELETE", path, { version, query });
    if (r.status >= 300 && r.status !== 404) throw new Error(`DELETE ${path} returned ${r.status}: ${r.text.slice(0, 200)}`);
  };
  const projectId = await projectIdOf(t);
  await attempt("restore pipeline settings", restore);

  const repos = (await repoList(t)).filter((r) => ours(t, r.name));
  for (const c of await policyList(t)) {
    const repoId = c.settings?.scope?.[0]?.repositoryId;
    const projectWide = repoId === null || repoId === undefined;
    if (!keepPolicies.has(c.id) && (projectWide || repos.some((r) => r.id === repoId))) await attempt(`policy ${c.id}`, () => del(`${t.project}/_apis/policy/configurations/${c.id}`, V.policyConfigurations));
  }
  for (const p of (await pipelineList(t)).filter((d) => ours(t, d.name))) await attempt(`pipeline ${p.name}`, () => del(`${t.project}/_apis/build/definitions/${p.id}`, V.buildDefinitions));
  for (const r of repos) await attempt(`repository ${r.name}`, () => del(`${t.project}/_apis/git/repositories/${r.id}`, V.repositories));
  for (const e of (await endpointList(t)).filter((x) => ours(t, x.name))) await attempt(`service connection ${e.name}`, () => del(`_apis/serviceendpoint/endpoints/${e.id}`, V.serviceEndpoints, { projectIds: projectId }));
  for (const g of (await groupList(t)).filter((x) => ours(t, x.name))) await attempt(`variable group ${g.name}`, () => del(`_apis/distributedtask/variablegroups/${g.id}`, V.variableGroups, { projectIds: projectId }));
  for (const e of (await envList(t)).filter((x) => ours(t, x.name))) await attempt(`environment ${e.name}`, () => del(`${t.project}/_apis/distributedtask/environments/${e.id}`, V.environments));
  for (const q of (await queueList(t)).filter((x) => ours(t, x.pool?.name ?? x.name))) await attempt(`agent queue ${q.name}`, () => del(`${t.project}/_apis/distributedtask/queues/${q.id}`, V.agentQueues));
  for (const p of (await poolList(t)).filter((x) => ours(t, x.name))) await attempt(`agent pool ${p.name}`, () => del(`_apis/distributedtask/pools/${p.id}`, V.agentPools));
  return problems;
}

// --- the scenarios -------------------------------------------------------------

const SCENARIO_TIMEOUT = 600_000;

/**
 * The pipeline settings the settings scenario may use, in the order it tries
 * them. Each is one the policy schema accepts; an organization-level setting
 * can hold any of them in a project.
 */
const SETTING_CANDIDATES = ["statusBadgesArePrivate", "publishPipelineMetadata"] as const;

/** What the cycles' secret variables carry in these scenarios. Never printed. */
const secretValue = (t: Target, what: string): string => `${t.prefix}-${what}-secret-value`;

export function defineScenarios(getTarget: () => Target): void {
  const T = (): Target => getTarget();
  const name = (suffix: string): string => `${T().prefix}-${suffix}`;
  let settingsBefore: Rec | undefined;
  let pipeline: { repoId: string; pipelineId: number } | undefined;
  const policyIdsAtStart = new Set<number>();
  const pipelineName = (): string => name("ci");
  const repoName = (): string => name("repo");
  const poolName = (): string => name("pool");

  beforeAll(async () => {
    const t = T();
    // The project is the one the variable names, and it exists under exactly that name.
    const p = await ok(t, "GET", `_apis/projects/${encodeURIComponent(t.project)}`, { version: V.projects });
    expect(p.body.name, "the project the suite was told to use").toBe(t.project);
    // Policy configurations have no name to carry the prefix, so the project must hold none of its own.
    const existing = await policyList(t);
    if (existing.length > 0) throw new Error(`the project ${t.project} holds ${existing.length} policy configurations; the live suite needs a project with none`);
    for (const c of existing) policyIdsAtStart.add(c.id);
    settingsBefore = (await ok(t, "GET", `${t.project}/_apis/build/generalsettings`, { version: V.buildGeneralSettings })).body;
    pipeline = await t.fixtures.repoWithPipeline(repoName(), pipelineName());
    await t.fixtures.pool(poolName());
  }, 600_000);

  afterAll(async () => {
    const t = T();
    const problems = await cleanup(t, policyIdsAtStart, async () => {
      if (settingsBefore === undefined) return;
      for (const field of SETTING_CANDIDATES) {
        if (typeof settingsBefore[field] !== "boolean") continue;
        await ok(t, "PATCH", `${t.project}/_apis/build/generalsettings`, { version: V.buildGeneralSettings, body: { [field]: settingsBefore[field] } });
      }
    });
    if (problems.length > 0) throw new Error(`cleanup left things behind under the prefix ${t.prefix}:\n${problems.join("\n")}`);
  }, 600_000);

  it("finds every policy type the cycles name in the project's policy/types, by display name", async () => {
    const t = T();
    const types = await all<Rec>(t, `${t.project}/_apis/policy/types`, { version: V.policyTypes });
    const names = new Set(types.map((x) => String(x.displayName).toLowerCase()));
    for (const [type, display] of Object.entries(TYPE_DISPLAY_NAMES)) {
      expect(display.some((d) => names.has(d.toLowerCase())), `policy type ${type} (${display.join(" or ")}) is in policy/types`).toBe(true);
    }
  });

  it("pipeline settings: plan, apply, drift, correction, on a setting the organization does not hold", async () => {
    const t = T();
    const path = `${t.project}/_apis/build/generalsettings`;
    const read = async () => (await ok(t, "GET", path, { version: V.buildGeneralSettings })).body as Rec;
    const patch = (body: Rec) => ok(t, "PATCH", path, { version: V.buildGeneralSettings, body });

    // An organization-level setting can hold a project's value: a PATCH is answered and the value stays.
    // Try each candidate, flipping it and setting it back, and use the first one the project lets change.
    let field: string | undefined;
    const held: string[] = [];
    for (const candidate of SETTING_CANDIDATES) {
      const before = (await read())[candidate];
      if (typeof before !== "boolean") continue;
      const flipped = await patch({ [candidate]: !before });
      await patch({ [candidate]: before });
      if (flipped.body?.[candidate] === !before) {
        field = candidate;
        break;
      }
      held.push(candidate);
    }
    if (field === undefined) throw new Error(`the organization holds every pipeline setting the scenario can use (${held.join(", ")}); allow one of them to change in the project`);

    const now = (await read())[field] as boolean;
    const policy = policyFor(t, { pipelineSettings: { [field]: !now } });

    const dry = await reconcile(t, policy, "dry-run", "pipeline-settings");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} pipeline-settings: update pipeline-settings ${t.project} ${field}: ${now} -> ${!now}`);
    expect((await read())[field]).toBe(now);

    const applied = await reconcile(t, policy, "apply", "pipeline-settings");
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("applied 1, failed 0");
    expect((await read())[field]).toBe(!now);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipeline-settings"), "pipeline-settings");

    await patch({ [field]: now });
    const drift = await reconcile(t, policy, "dry-run", "pipeline-settings");
    expect(drift.stdout).toContain(`${field}: ${now} -> ${!now}`);
    expect((await reconcile(t, policy, "apply", "pipeline-settings")).code).toBe(0);
    expect((await read())[field]).toBe(!now);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipeline-settings"), "pipeline-settings");

    await patch({ [field]: now });
    expect((await read())[field], "the setting is back to its value before the scenario").toBe(now);
  }, SCENARIO_TIMEOUT);

  it("repositories: a default branch that does not exist is refused on an empty repository, and the apply exits 3 naming the ref", async () => {
    const t = T();
    const repo = name("empty");
    const { id } = await t.fixtures.emptyRepo(repo);
    const policy = policyFor(t, { repos: { [repo]: { defaultBranch: "trunk" } } });
    const dry = await reconcile(t, policy, "dry-run", "repos");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`update repo ${repo}`);
    const applied = await reconcile(t, policy, "apply", "repos");
    expect(applied.code, applied.all).toBe(3);
    expect(applied.stdout).toContain("applied 0, failed 1");
    expect(applied.all).toContain("TF401020");
    expect(applied.all).toContain("refs/heads/trunk");
    const live = await ok(t, "GET", `${t.project}/_apis/git/repositories/${id}`, { version: V.repositories });
    expect(live.body.defaultBranch, "an empty repository has no default branch").toBeUndefined();
  }, SCENARIO_TIMEOUT);

  it("repositories: a default branch that exists is set", async () => {
    const t = T();
    const repo = name("branches");
    const { id } = await t.fixtures.emptyRepo(repo);
    const commit = await pushFirstCommit(t, id, "refs/heads/main", "/README.md", "seed\n");
    const created = await ok(t, "POST", `${t.project}/_apis/git/repositories/${id}/refs`, {
      version: V.refs,
      body: [{ name: "refs/heads/trunk", oldObjectId: ZERO_OBJECT_ID, newObjectId: commit }],
    });
    expect(created.body.value[0].success, "the branch trunk is made").toBe(true);

    const policy = policyFor(t, { repos: { [repo]: { defaultBranch: "trunk" } } });
    const dry = await reconcile(t, policy, "dry-run", "repos");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`update repo ${repo} defaultBranch:`);
    const applied = await reconcile(t, policy, "apply", "repos");
    expect(applied.code, applied.all).toBe(0);
    const live = await ok(t, "GET", `${t.project}/_apis/git/repositories/${id}`, { version: V.repositories });
    expect(live.body.defaultBranch).toBe("refs/heads/trunk");
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "repos"), "repos");
  }, SCENARIO_TIMEOUT);

  it("repositories: a new repository declared with initialize is made with its default branch in one apply", async () => {
    const t = T();
    const repo = name("init");
    const policy = policyFor(t, { repos: { [repo]: { defaultBranch: "trunk", initialize: true } } });
    const dry = await reconcile(t, policy, "dry-run", "repos");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`create repo ${repo}`);
    expect(dry.all).not.toContain("warning:");
    const applied = await reconcile(t, policy, "apply", "repos");
    expect(applied.code, applied.all).toBe(0);
    const repos = await ok(t, "GET", `${t.project}/_apis/git/repositories`, { version: V.repositories });
    const live = (repos.body.value as Array<{ id: string; name: string; defaultBranch?: string }>).find((r) => r.name === repo);
    expect(live?.defaultBranch).toBe("refs/heads/trunk");
    const refs = await ok(t, "GET", `${t.project}/_apis/git/repositories/${live!.id}/refs`, { version: V.refs, query: { filter: "heads/" } });
    expect((refs.body.value as Array<{ name: string }>).map((r) => r.name)).toEqual(["refs/heads/trunk"]);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "repos"), "repos");
    expect((await reconcile(t, policy, "apply", "repos")).code).toBe(0);
  }, SCENARIO_TIMEOUT);

  it("repositories: a new repository with a default branch and no initialize warns that the branch must be pushed first, and the apply exits 0", async () => {
    const t = T();
    const repo = name("noinit");
    const policy = policyFor(t, { repos: { [repo]: { defaultBranch: "trunk" } } });
    const dry = await reconcile(t, policy, "dry-run", "repos");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.all).toContain("push it first, or declare initialize: true");
    const applied = await reconcile(t, policy, "apply", "repos");
    expect(applied.code, applied.all).toBe(0);
    expect(applied.all).not.toContain("TF401020");
  }, SCENARIO_TIMEOUT);

  it("branch policies: plan, apply, drift, correction, delete", async () => {
    const t = T();
    const repo = repoName();
    // A default-branch policy is project-wide, so it is declared at the project level. The suite starts only in a
    // project with no policy configuration, so everything found here is the run's own.
    const section = (project: unknown[], onRepo: unknown[]) => ({ branchPolicies: project, repos: { [repo]: { branchPolicies: onRepo } } });
    const policy = policyFor(
      t,
      section(
        [{ type: "comment-resolution", matchKind: "defaultBranch" }],
        [
          { type: "minimum-reviewers", refName: "main", minimumApproverCount: 2 },
          { type: "merge-strategy", refName: "main", allowSquash: true, allowNoFastForward: false },
        ],
      ),
    );
    const mine = async () => (await policyList(t)).filter((c) => !policyIdsAtStart.has(c.id));

    const dry = await reconcile(t, policy, "dry-run", "branch-policies");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} branch-policies: 3 to create, 0 to update, 0 to delete`);
    expect(await mine()).toHaveLength(0);

    const applied = await reconcile(t, policy, "apply", "branch-policies");
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("applied 3, failed 0");
    const live = await mine();
    expect(live).toHaveLength(3);
    // The match kind of a default-branch policy: what the service stores for the spelling the warden writes.
    const dflt = live.find((c) => c.settings.scope.some((s: Rec) => lowerEq(s.matchKind, "defaultBranch")))!;
    expect(dflt, "a configuration stored with the defaultBranch match kind").toBeDefined();
    expect(String(dflt.settings.scope[0].matchKind).toLowerCase()).toBe("defaultbranch");
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "branch-policies"), "branch-policies");

    const min = live.find((c) => c.type?.displayName === "Minimum number of reviewers" || c.type?.displayName === "Minimum approval count")!;
    await ok(t, "PUT", `${t.project}/_apis/policy/configurations/${min.id}`, {
      version: V.policyConfigurations,
      body: { ...min, settings: { ...min.settings, minimumApproverCount: 1 } },
    });
    const drift = await reconcile(t, policy, "dry-run", "branch-policies");
    expect(drift.stdout).toContain("minimumApproverCount: 1 -> 2");
    expect((await reconcile(t, policy, "apply", "branch-policies")).code).toBe(0);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "branch-policies"), "branch-policies");

    // Delete: only the configurations of the declared repository are in reach.
    const gone = policyFor(t, section([], []), { owned: ["branch-policy"] });
    const plan = await reconcile(t, gone, "dry-run", "branch-policies");
    expect(plan.stdout).toContain("3 to delete");
    const removed = await reconcile(t, gone, "apply", "branch-policies", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(await mine()).toHaveLength(0);
  }, SCENARIO_TIMEOUT);

  it("service connections: plan, apply, drift, correction, delete", async () => {
    const t = T();
    const conn = name("conn");
    const secret = secretValue(t, "conn");
    const env = { [`AZDO_SECRET_${upperEnv(conn)}`]: secret };
    const section = (description: string) => ({
      serviceConnections: {
        [conn]: {
          type: "generic",
          url: "https://registry.example.invalid",
          description,
          authorization: { scheme: "UsernamePassword", parameters: { username: "bot" } },
          secretParameters: ["password"],
        },
      },
    });
    const policy = policyFor(t, section("created by the warden"));

    const dry = await reconcile(t, policy, "dry-run", "service-connections", { env });
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} service-connections: create service-connection ${conn}`);
    expect(named(await endpointList(t), conn)).toBeUndefined();

    const applied = await reconcile(t, policy, "apply", "service-connections", { env });
    expect(applied.code, applied.all).toBe(0);
    expect(applied.all).not.toContain(secret);
    const made = named(await endpointList(t), conn)!;
    expect(made.description).toBe("created by the warden");
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "service-connections", { env }), "service-connections");

    // The service keeps the description on each project reference, so the change is made there.
    await ok(t, "PUT", `_apis/serviceendpoint/endpoints/${made.id}`, {
      version: V.serviceEndpoints,
      body: {
        ...made,
        description: "changed out of band",
        authorization: { scheme: "UsernamePassword", parameters: { username: "bot", password: secret } },
        serviceEndpointProjectReferences: (made.serviceEndpointProjectReferences as Rec[]).map((r) => ({ ...r, description: "changed out of band" })),
      },
    });
    const drift = await reconcile(t, policy, "dry-run", "service-connections", { env });
    expect(drift.stdout).toContain('description: "changed out of band" -> "created by the warden"');
    expect((await reconcile(t, policy, "apply", "service-connections", { env })).code).toBe(0);
    expect(named(await endpointList(t), conn)!.description).toBe("created by the warden");
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "service-connections", { env }), "service-connections");

    await assertOnlyOurs(t, "service-connection");
    const gone = policyFor(t, { serviceConnections: {} }, { owned: ["service-connection"] });
    expect((await reconcile(t, gone, "dry-run", "service-connections")).stdout).toContain(`delete service-connection ${conn}`);
    const removed = await reconcile(t, gone, "apply", "service-connections", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(named(await endpointList(t), conn)).toBeUndefined();
  }, SCENARIO_TIMEOUT);

  it("variable groups: plan, apply, drift, correction, delete, and what the service does with secrets", async () => {
    const t = T();
    const group = name("vars");
    const secret = secretValue(t, "vars");
    const env = { [`AZDO_SECRET_${upperEnv(group)}_API_KEY`]: secret };
    const section = (description: string) => ({
      variableGroups: { [group]: { description, variables: { LOG_LEVEL: { value: "info" }, API_KEY: { secret: true } } } },
    });
    const policy = policyFor(t, section("created by the warden"));
    const projectId = await projectIdOf(t);
    const ref = { projectReference: { id: projectId, name: t.project }, name: group };

    // A group needs at least one variable: the service refuses an empty one.
    const empty = await rest(t, "POST", "_apis/distributedtask/variablegroups", {
      version: V.variableGroups,
      body: { name: name("empty-vars"), type: "Vsts", variables: {}, variableGroupProjectReferences: [{ ...ref, name: name("empty-vars") }] },
    });
    expect(empty.status, "a variable group with no variable is refused").toBeGreaterThanOrEqual(400);
    expect(named(await groupList(t), name("empty-vars"))).toBeUndefined();

    const dry = await reconcile(t, policy, "dry-run", "variable-groups", { env });
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} variable-groups: create variable-group ${group}`);
    expect(named(await groupList(t), group)).toBeUndefined();

    const applied = await reconcile(t, policy, "apply", "variable-groups", { env });
    expect(applied.code, applied.all).toBe(0);
    expect(applied.all).not.toContain(secret);
    const made = named(await groupList(t), group)!;
    expect(made.description).toBe("created by the warden");
    expect(made.variables.LOG_LEVEL.value).toBe("info");
    expect(made.variables.API_KEY.isSecret).toBe(true);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "variable-groups", { env }), "variable-groups");

    // Behind the warden's back: a changed description and value, written with the secret sent back as null.
    // The service keeps the description on the project reference. The list returns the references as null,
    // so the reference is built here.
    await ok(t, "PUT", `_apis/distributedtask/variablegroups/${made.id}`, {
      version: V.variableGroups,
      body: {
        name: group,
        description: "changed out of band",
        type: "Vsts",
        variables: { LOG_LEVEL: { value: "debug" }, API_KEY: { value: null, isSecret: true } },
        variableGroupProjectReferences: [{ ...ref, description: "changed out of band" }],
      },
    });
    const drift = await reconcile(t, policy, "dry-run", "variable-groups", { env });
    expect(drift.stdout).toContain('description: "changed out of band" -> "created by the warden"');
    expect(drift.stdout).toContain('value: "debug" -> "info"');

    // The warden's own correction is a PUT that sends the secret back as null. The service answers it and the
    // variable is still there and still secret. The value itself is never readable, so only that much can be read back.
    const fixed = await reconcile(t, policy, "apply", "variable-groups");
    expect(fixed.code, fixed.all).toBe(0);
    const after = named(await groupList(t), group)!;
    expect(after.description).toBe("created by the warden");
    expect(after.variables.LOG_LEVEL.value).toBe("info");
    expect(after.variables.API_KEY.isSecret, "a PUT with a null secret keeps the variable secret").toBe(true);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "variable-groups"), "variable-groups");

    await assertOnlyOurs(t, "variable-group");
    const gone = policyFor(t, { variableGroups: {} }, { owned: ["variable-group", "variable"] });
    expect((await reconcile(t, gone, "dry-run", "variable-groups")).stdout).toContain(`delete variable-group ${group}`);
    const removed = await reconcile(t, gone, "apply", "variable-groups", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(named(await groupList(t), group)).toBeUndefined();
  }, SCENARIO_TIMEOUT);

  it("environments with checks: plan, apply, drift, correction, delete", async () => {
    const t = T();
    const envName = name("env");
    const section = (description: string) => ({
      environments: {
        [envName]: {
          description,
          checks: { businessHours: { businessDays: ["Monday", "Tuesday", "Wednesday"], timeZone: "UTC", startTime: "04:00", endTime: "11:00", timeout: 1440 } },
        },
      },
    });
    const policy = policyFor(t, section("created by the warden"));

    const dry = await reconcile(t, policy, "dry-run", "environments");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} environments: create environment ${envName}`);
    expect(dry.stdout).toContain(`create environment-check ${envName}/business-hours`);
    expect(named(await envList(t), envName)).toBeUndefined();

    const applied = await reconcile(t, policy, "apply", "environments");
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("applied 2, failed 0");
    const made = named(await envList(t), envName)!;
    const checks = await checksOf(t, made.id);
    expect(checks).toHaveLength(1);
    // The unit of a check's timeout: the number the policy declares is the number the service stores.
    expect(checks[0].timeout, "timeout is stored as declared").toBe(1440);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "environments"), "environments");

    await ok(t, "PATCH", `${t.project}/_apis/distributedtask/environments/${made.id}`, { version: V.environments, body: { name: envName, description: "changed out of band" } });
    await ok(t, "DELETE", `${t.project}/_apis/pipelines/checks/configurations/${checks[0].id}`, { version: V.checkConfigurations });
    const drift = await reconcile(t, policy, "dry-run", "environments");
    expect(drift.stdout).toContain('description: "changed out of band" -> "created by the warden"');
    expect(drift.stdout).toContain(`create environment-check ${envName}/business-hours`);
    expect((await reconcile(t, policy, "apply", "environments")).code).toBe(0);
    expect(await checksOf(t, made.id)).toHaveLength(1);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "environments"), "environments");

    // The environment delete route.
    await assertOnlyOurs(t, "environment");
    const gone = policyFor(t, { environments: {} }, { owned: ["environment", "environment-check"] });
    expect((await reconcile(t, gone, "dry-run", "environments")).stdout).toContain(`delete environment ${envName}`);
    const removed = await reconcile(t, gone, "apply", "environments", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(named(await envList(t), envName), "the environment is gone").toBeUndefined();
  }, SCENARIO_TIMEOUT);

  it("agent queues: plan, apply, drift, correction, delete", async () => {
    const t = T();
    const pool = poolName();
    const policy = policyFor(t, { agentQueues: { [pool]: {} } });
    const queueOf = async () => (await queueList(t)).find((q) => lowerEq(q.pool?.name ?? q.name, pool));

    const dry = await reconcile(t, policy, "dry-run", "agent-queues");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} agent-queues: create agent-queue ${pool}`);
    expect(await queueOf()).toBeUndefined();

    expect((await reconcile(t, policy, "apply", "agent-queues")).code).toBe(0);
    const made = (await queueOf())!;
    expect(made).toBeDefined();
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "agent-queues"), "agent-queues");

    await ok(t, "DELETE", `${t.project}/_apis/distributedtask/queues/${made.id}`, { version: V.agentQueues });
    expect((await reconcile(t, policy, "dry-run", "agent-queues")).stdout).toContain(`create agent-queue ${pool}`);
    expect((await reconcile(t, policy, "apply", "agent-queues")).code).toBe(0);
    expect(await queueOf()).toBeDefined();
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "agent-queues"), "agent-queues");

    await assertOnlyOurs(t, "agent-queue");
    const gone = policyFor(t, { agentQueues: {} }, { owned: ["agent-queue"] });
    expect((await reconcile(t, gone, "dry-run", "agent-queues")).stdout).toContain(`delete agent-queue ${pool}`);
    const removed = await reconcile(t, gone, "apply", "agent-queues", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(await queueOf()).toBeUndefined();
  }, SCENARIO_TIMEOUT);

  it("pipeline permissions: plan, apply, drift, correction, on all five resource types", async () => {
    const t = T();
    const projectId = await projectIdOf(t);
    const ci = pipelineName();
    const conn = name("pp-conn");
    const envName = name("pp-env");
    const group = name("pp-vars");
    const pool = name("pp-pool");
    const poolFixture = await t.fixtures.pool(pool);
    const repo = repoName();

    // The resources, made here rather than by the warden, each closed to every pipeline.
    const endpoint = (
      await ok(t, "POST", "_apis/serviceendpoint/endpoints", {
        version: V.serviceEndpoints,
        body: {
          name: conn,
          type: "generic",
          url: "https://registry.example.invalid",
          authorization: { scheme: "UsernamePassword", parameters: { username: "bot", password: secretValue(t, "pp") } },
          serviceEndpointProjectReferences: [{ projectReference: { id: projectId, name: t.project }, name: conn }],
        },
      })
    ).body;
    const environment = (await ok(t, "POST", `${t.project}/_apis/distributedtask/environments`, { version: V.environments, body: { name: envName } })).body;
    const vg = (
      await ok(t, "POST", "_apis/distributedtask/variablegroups", {
        version: V.variableGroups,
        body: { name: group, type: "Vsts", variables: { A: { value: "1" } }, variableGroupProjectReferences: [{ projectReference: { id: projectId, name: t.project }, name: group }] },
      })
    ).body;
    const queue = (await ok(t, "POST", `${t.project}/_apis/distributedtask/queues`, { version: V.agentQueues, query: { authorizePipelines: false }, body: { name: pool, pool: { id: poolFixture.id } } })).body;

    const resources: Array<[string, string | number]> = [
      ["endpoint", endpoint.id],
      ["environment", environment.id],
      ["variablegroup", vg.id],
      ["queue", queue.id],
      ["repository", `${projectId}.${pipeline!.repoId}`],
    ];
    const close = async () => {
      for (const [type, id] of resources) await setPermission(t, type, id, { allPipelines: { authorized: false }, pipelines: [{ id: pipeline!.pipelineId, authorized: false }] });
    };
    await close();

    const policy = policyFor(t, {
      serviceConnections: { [conn]: { pipelines: "all" } },
      environments: { [envName]: { pipelines: [ci] } },
      variableGroups: { [group]: { pipelines: [ci] } },
      agentQueues: { [pool]: { pipelines: [] } },
      repos: { [repo]: { pipelines: [ci] } },
    });
    const state = async (type: string, id: string | number) => {
      const r = await getPermission(t, type, id);
      // The five resourceType values the cycle sends are all accepted.
      expect(r.status, `GET pipelinepermissions/${type}`).toBe(200);
      return { all: r.body.allPipelines?.authorized === true, ids: (r.body.pipelines ?? []).filter((p: Rec) => p.authorized === true).map((p: Rec) => p.id) as number[] };
    };

    const dry = await reconcile(t, policy, "dry-run", "pipeline-permissions");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`update pipeline-permission service-connection/${conn} allPipelines: false -> true`);
    expect(dry.stdout).toContain(`update pipeline-permission environment/${envName} pipelines: [] -> ["${ci}"]`);
    expect(dry.stdout).toContain(`update pipeline-permission variable-group/${group} pipelines: [] -> ["${ci}"]`);
    expect(dry.stdout).toContain(`update pipeline-permission repository/${repo} pipelines: [] -> ["${ci}"]`);
    expect(dry.stdout).not.toContain(`agent-queue/${pool}`);
    expect(await state("endpoint", endpoint.id)).toEqual({ all: false, ids: [] });

    const applied = await reconcile(t, policy, "apply", "pipeline-permissions");
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("applied 4, failed 0");
    expect((await state("endpoint", endpoint.id)).all).toBe(true);
    expect((await state("environment", environment.id)).ids).toEqual([pipeline!.pipelineId]);
    expect((await state("variablegroup", vg.id)).ids).toEqual([pipeline!.pipelineId]);
    expect(await state("queue", queue.id)).toEqual({ all: false, ids: [] });
    expect((await state("repository", `${projectId}.${pipeline!.repoId}`)).ids).toEqual([pipeline!.pipelineId]);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipeline-permissions"), "pipeline-permissions");

    await setPermission(t, "endpoint", endpoint.id, { allPipelines: { authorized: false } });
    await setPermission(t, "queue", queue.id, { pipelines: [{ id: pipeline!.pipelineId, authorized: true }] });
    const drift = await reconcile(t, policy, "dry-run", "pipeline-permissions");
    expect(drift.stdout).toContain(`service-connection/${conn} allPipelines: false -> true`);
    expect(drift.stdout).toContain(`agent-queue/${pool} pipelines: ["${ci}"] -> []`);
    expect((await reconcile(t, policy, "apply", "pipeline-permissions")).code).toBe(0);
    expect((await state("endpoint", endpoint.id)).all).toBe(true);
    expect((await state("queue", queue.id)).ids).toEqual([]);
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipeline-permissions"), "pipeline-permissions");
  }, SCENARIO_TIMEOUT);

  // Last, since its delete step keeps only the fixture pipeline the scenarios above use.
  it("pipelines: plan, apply, drift, correction, rename, delete", async () => {
    const t = T();
    const first = name("yaml");
    const second = name("yaml-renamed");
    const fields = { repository: repoName(), branch: "main", yamlPath: "/azure-pipelines.yml" };
    const policy = policyFor(t, { pipelines: { [first]: fields } });
    const byName = async (n: string) => (await pipelineList(t, true)).find((d) => lowerEq(d.name, n));

    const dry = await reconcile(t, policy, "dry-run", "pipelines");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${scopeOf(t)} pipelines: create pipeline ${first}`);
    expect(await byName(first)).toBeUndefined();

    const applied = await reconcile(t, policy, "apply", "pipelines");
    expect(applied.code, applied.all).toBe(0);
    const made = (await byName(first))!;
    expect(made.process).toMatchObject({ type: 2 });
    expect(String(made.process.yamlFilename).replace(/^\//, "")).toBe("azure-pipelines.yml");
    expect(made.repository).toMatchObject({ name: repoName(), defaultBranch: "refs/heads/main" });
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipelines"), "pipelines");

    // Drift: the default branch changed behind the warden's back, with the update the reference gives (GET, change, PUT).
    const path = `${t.project}/_apis/build/definitions/${made.id}`;
    const current = (await ok(t, "GET", path, { version: V.buildDefinitions })).body;
    await ok(t, "PUT", path, { version: V.buildDefinitions, body: { ...current, repository: { ...current.repository, defaultBranch: "refs/heads/drift" } } });
    const drift = await reconcile(t, policy, "dry-run", "pipelines");
    expect(drift.stdout).toContain(`update pipeline ${first} branch: "refs/heads/drift" -> "refs/heads/main"`);
    expect((await reconcile(t, policy, "apply", "pipelines")).code).toBe(0);
    expect((await byName(first))!.repository.defaultBranch).toBe("refs/heads/main");
    expectNoChanges(t, await reconcile(t, policy, "dry-run", "pipelines"), "pipelines");

    // A rename through previously keeps the definition's id.
    const renamed = policyFor(t, { pipelines: { [second]: { previously: first, ...fields } } });
    expect((await reconcile(t, renamed, "dry-run", "pipelines")).stdout).toContain(`update pipeline ${second} name: "${first}" -> "${second}"`);
    const r = await reconcile(t, renamed, "apply", "pipelines");
    expect(r.code, r.all).toBe(0);
    expect((await byName(second))?.id).toBe(made.id);
    expect(await byName(first)).toBeUndefined();
    expectNoChanges(t, await reconcile(t, renamed, "dry-run", "pipelines"), "pipelines");

    await assertOnlyOurs(t, "pipeline");
    const gone = policyFor(t, { pipelines: { [pipelineName()]: {} } }, { owned: ["pipeline"] });
    expect((await reconcile(t, gone, "dry-run", "pipelines")).stdout).toContain(`delete pipeline ${second}`);
    const removed = await reconcile(t, gone, "apply", "pipelines", { flags: ["--allow-guardrail-override"] });
    expect(removed.code, removed.all).toBe(0);
    expect(await byName(second)).toBeUndefined();
    expect(await byName(pipelineName())).toBeDefined();
  }, SCENARIO_TIMEOUT);
}

// --- fixtures ---------------------------------------------------------------------

/** The repository and pool calls both targets share. */
async function createRepo(t: Target, repo: string): Promise<string> {
  return (await ok(t, "POST", `${t.project}/_apis/git/repositories`, { version: V.repositories, body: { name: repo } })).body.id as string;
}

const ZERO_OBJECT_ID = "0000000000000000000000000000000000000000";

/** Push the first commit of an empty repository, one file on `branch`, and return the commit's id. */
async function pushFirstCommit(t: Target, repoId: string, branch: string, path: string, content: string): Promise<string> {
  const r = await ok(t, "POST", `${t.project}/_apis/git/repositories/${repoId}/pushes`, {
    version: V.pushes,
    body: {
      refUpdates: [{ name: branch, oldObjectId: ZERO_OBJECT_ID }],
      commits: [{ comment: "seed", changes: [{ changeType: "add", item: { path }, newContent: { content, contentType: "rawtext" } }] }],
    },
  });
  return (r.body.refUpdates?.[0]?.newObjectId ?? r.body.commits?.[0]?.commitId) as string;
}

const PIPELINE_YAML = "trigger: none\npool:\n  vmImage: ubuntu-latest\nsteps:\n  - script: echo ok\n";
async function createPool(t: Target, name: string): Promise<{ id: number }> {
  const r = await ok(t, "POST", "_apis/distributedtask/pools", { version: V.agentPools, body: { name, autoProvision: false, autoUpdate: false } });
  return { id: r.body.id as number };
}

/**
 * The fixtures of a real organization: a pushed commit and a YAML pipeline are
 * made through the Git pushes and Pipelines APIs.
 */
export function liveFixtures(getTarget: () => Target): Fixtures {
  return {
    async emptyRepo(name) {
      return { id: await createRepo(getTarget(), name) };
    },
    async repoWithPipeline(repo, pipeline) {
      const t = getTarget();
      const repoId = await createRepo(t, repo);
      await pushFirstCommit(t, repoId, "refs/heads/main", "/azure-pipelines.yml", PIPELINE_YAML);
      const made = await ok(t, "POST", `${t.project}/_apis/pipelines`, {
        version: "7.1",
        body: { name: pipeline, folder: "\\", configuration: { type: "yaml", path: "/azure-pipelines.yml", repository: { id: repoId, type: "azureReposGit" } } },
      });
      return { repoId, pipelineId: made.body.id as number };
    },
    pool: (name) => createPool(getTarget(), name),
  };
}

/** The fixtures of the mock: it has no pipeline-create route, so the pipeline is seeded. */
export function mockFixtures(getTarget: () => Target, seedPipeline: (project: string, name: string) => Promise<void>): Fixtures {
  return {
    async emptyRepo(name) {
      return { id: await createRepo(getTarget(), name) };
    },
    async repoWithPipeline(repo, pipeline) {
      const t = getTarget();
      const repoId = await createRepo(t, repo);
      await pushFirstCommit(t, repoId, "refs/heads/main", "/azure-pipelines.yml", PIPELINE_YAML);
      await seedPipeline(t.project, pipeline);
      const def = (await pipelineList(t)).find((d) => d.name === pipeline)!;
      return { repoId, pipelineId: def.id as number };
    },
    pool: (name) => createPool(getTarget(), name),
  };
}

/**
 * What only the real service can say: a bad token. Unless the request asks
 * for a 401, the service sends a request it cannot authenticate to sign in:
 * a redirect (302) whose Location is its `_signin` page, or a 203 carrying
 * the sign-in page. The CLI turns any of these into an authentication failure
 * (exit 3) that names the organization. The mock answers 401, so these run
 * in the live suite only.
 */
export function defineSignInScenarios(getTarget: () => Target): void {
  it("sends a bad token to sign in (a redirect to the sign-in page or a 203 page), and the CLI exits 3 naming the organization", async () => {
    const t = getTarget();
    const bad = `Basic ${Buffer.from(":not-a-valid-token").toString("base64")}`;
    const raw = await rest(t, "GET", "_apis/projects", { version: V.projects, authorization: bad, suppressRedirect: false });
    const location = raw.headers.get("location") ?? "";
    const redirected = raw.status >= 300 && raw.status < 400 && /\/_signin/i.test(location);
    const page = raw.status === 203 && /sign in/i.test(raw.text);
    expect(redirected || page, `a request the service cannot authenticate, without the redirect suppressed, answered ${raw.status} ${location}`).toBe(true);
    const suppressed = await rest(t, "GET", "_apis/projects", { version: V.projects, authorization: bad, suppressRedirect: true });
    expect(suppressed.status, "the same request asking for a 401").toBe(401);

    const out = await reconcile({ ...t, cliArgs: ["--auth", "pat"] }, policyFor(t, { pipelineSettings: { statusBadgesArePrivate: true } }), "dry-run", "pipeline-settings", { env: { AZDO_TOKEN: "not-a-valid-token" } });
    expect(out.code, out.all).toBe(3);
    expect(out.all).toContain(t.org);
  }, 120_000);
}
