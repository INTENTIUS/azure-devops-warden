/**
 * Test scaffolding for cycles and the runner: a recording fake client, a
 * countable budget, scopes and a diff context. Not a test file (no `.test`
 * suffix), so vitest does not run it; only tests import it.
 *
 * A cycle's unit test drives its four steps against `fakeClient`. Its mock
 * area in `e2e/mock-azure-devops/areas/` covers the same requests over HTTP.
 */

import { BudgetExhaustedError, type RateBudget } from "@intentius/chant/reconcile";
import type { ApiRequest, ApiResponse, AzureDevOpsClient, ListOptions, QueryValue } from "../auth/client.js";
import type { AreaKey } from "../auth/api-versions.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { OrgConfig, ProjectConfig } from "../config/types.js";
import { orgScopeId, projectScopeId, type OrgScope, type ProjectScope } from "../config/scopes.js";
import { policyPath } from "../reconcile/origin.js";
import type { DiffContext } from "../reconcile/cycle.js";
import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import { declaredFieldChanges, defineCycle, diffNamed, diffSingleton, policyFieldPath, projectApi } from "./_shared.js";

export interface FakeCall {
  method: string;
  area: AreaKey;
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
}

/** An answer: a body, a function of the call, or an `Error` to throw. */
export type FakeAnswer = unknown | ((call: FakeCall) => unknown);

export interface FakeClient extends AzureDevOpsClient {
  calls: FakeCall[];
  /** The calls that were not GET. */
  writes(): FakeCall[];
}

/**
 * A client that records every call and answers from `routes`, keyed
 * `"METHOD path"` with the path after `/{organization}/` and no query. A
 * missing GET route is a 404; a missing write route answers `{}`. A list
 * answer is an array or `{ value: [...] }`.
 */
export function fakeClient(routes: Record<string, FakeAnswer> = {}, organization = "acme"): FakeClient {
  const calls: FakeCall[] = [];
  const answer = (call: FakeCall): unknown => {
    const key = `${call.method} ${call.path}`;
    if (!Object.hasOwn(routes, key)) {
      if (call.method === "GET") throw new AzureDevOpsApiError(`GET ${call.path} returned 404`, 404, "GET", call.path);
      return {};
    }
    const a = routes[key];
    const v = typeof a === "function" ? (a as (c: FakeCall) => unknown)(call) : a;
    if (v instanceof Error) throw v;
    return v;
  };
  const request = async <T>(req: ApiRequest, budget: RateBudget): Promise<ApiResponse<T>> => {
    budget.use();
    const call: FakeCall = { method: (req.method ?? "GET").toUpperCase(), area: req.area, path: req.path, query: req.query, body: req.body };
    calls.push(call);
    return { status: 200, headers: new Headers(), body: answer(call) as T };
  };
  const values = (body: unknown): unknown[] =>
    Array.isArray(body) ? body : Array.isArray((body as { value?: unknown })?.value) ? (body as { value: unknown[] }).value : [];
  const client: FakeClient = {
    organization,
    rateLimit: {},
    calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    request,
    async get<T>(area: AreaKey, path: string, budget: RateBudget, query?: Record<string, QueryValue>) {
      return (await request<T>({ area, path, query }, budget)).body;
    },
    async send<T>(method: string, area: AreaKey, path: string, body: unknown, budget: RateBudget, query?: Record<string, QueryValue>) {
      return (await request<T>({ method, area, path, body, query }, budget)).body;
    },
    async list<T>(area: AreaKey, path: string, budget: RateBudget, opts?: ListOptions) {
      return values((await request<unknown>({ area, path, query: opts?.query }, budget)).body) as T[];
    },
    async projectId(name: string, budget: RateBudget) {
      const all = (await client.list<{ id: string; name: string }>("projects", "_apis/projects", budget)) ?? [];
      const hit = all.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (!hit) throw new AzureDevOpsApiError(`project '${name}' was not found`, 404, "GET", "_apis/projects");
      return hit.id;
    },
    async repositoryId(project: string, name: string, budget: RateBudget) {
      const all = await client.list<{ id: string; name: string }>("repositories", `${encodeURIComponent(project)}/_apis/git/repositories`, budget);
      const hit = all.find((r) => r.name.toLowerCase() === name.toLowerCase());
      if (!hit) throw new AzureDevOpsApiError(`repository '${name}' was not found`, 404, "GET", "_apis/git/repositories");
      return hit.id;
    },
  };
  return client;
}

/** A budget of `n` requests that counts what it gave out. */
export function makeBudget(n = 1000): RateBudget & { readonly used: number } {
  let remaining = n;
  let used = 0;
  return {
    get remaining() {
      return remaining;
    },
    get exhausted() {
      return remaining <= 0;
    },
    get used() {
      return used;
    },
    use(k = 1) {
      if (remaining <= 0) throw new BudgetExhaustedError();
      remaining = Math.max(0, remaining - k);
      used += k;
    },
  };
}

export function orgScope(org = "acme", config: OrgConfig = {}): OrgScope {
  return { kind: "org", id: orgScopeId(org), org, config, path: policyPath("orgs", org) };
}

export function projectScope(project = "Platform", config: ProjectConfig = {}, org = "acme"): ProjectScope {
  return {
    kind: "project",
    id: projectScopeId(org, project),
    org,
    project,
    config,
    previously: config.previously,
    path: policyPath("orgs", org, "projects", project),
  };
}

/** A diff context whose organization owns `owned`. */
export function diffContext<S extends OrgScope | ProjectScope>(scope: S, owned: readonly string[] = []): DiffContext<S["kind"]> {
  return { scope: scope as never, isOwned: (type) => owned.includes(type) };
}

// ---------------------------------------------------------------------------
// Two fake cycles for the runner's and the command's tests. They are also the
// smallest examples of the two shapes a real cycle takes: a singleton section
// (one object per scope, update only) and a named collection (create, update,
// rename and owned delete). Neither is registered.
// ---------------------------------------------------------------------------

/** A singleton section on a project: `pipelineSettings`, read and written whole at `{project}/_apis/build/generalsettings`. */
export const fakeSettingsCycle = defineCycle({
  name: "fake-settings",
  verb: "policy-guardrail",
  scopeKind: "project",
  ownedTypes: [],
  buildDesired: (scope) => scope.config.pipelineSettings as Record<string, unknown> | undefined,
  fetchLive: ({ client, scope, budget }) => client.get<Record<string, unknown>>("buildGeneralSettings", projectApi(scope, "_apis/build/generalsettings"), budget),
  diff(desired, live, { scope }) {
    const entries: ChangeSetEntry[] = [];
    diffSingleton("fake-settings", scope.project, desired, live, entries);
    return { entries, managedCounts: {} };
  },
  async apply({ client, scope, budget }, entry) {
    const body = Object.fromEntries((entry.fields ?? []).map((f) => [f.field, f.after]));
    await client.send("PATCH", "buildGeneralSettings", projectApi(scope, "_apis/build/generalsettings"), body, budget);
  },
  fieldPath: (scope, _entry, field) => policyFieldPath(scope, "pipelineSettings", field),
});

interface FakeGroup {
  id: number;
  name: string;
  description?: string;
}

/** A named collection on a project: `variableGroups`, keyed by name, deletable as `variable-group`. */
export const fakeGroupsCycle = defineCycle({
  name: "fake-groups",
  verb: "secret-material",
  scopeKind: "project",
  ownedTypes: ["variable-group"],
  buildDesired: (scope) => scope.config.variableGroups as Record<string, Record<string, unknown>> | undefined,
  async fetchLive({ client, scope, budget }) {
    const groups = await client.list<FakeGroup>("variableGroups", projectApi(scope, "_apis/distributedtask/variablegroups"), budget);
    return new Map(groups.map((g) => [g.name, g]));
  },
  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const n = diffNamed({ resourceType: "variable-group", desired, live, compareFields: (d, l) => declaredFieldChanges(d, l), ctx, out: entries });
    return { entries, managedCounts: { "variable-group": n } };
  },
  async apply({ client, scope, budget }, entry) {
    const base = projectApi(scope, "_apis/distributedtask/variablegroups");
    if (entry.kind === "create") await client.send("POST", "variableGroups", base, { name: entry.key, ...(entry.after as object) }, budget);
    else if (entry.kind === "update") await client.send("PUT", "variableGroups", `${base}/${(entry.before as FakeGroup).id}`, entry.after, budget);
    else await client.send("DELETE", "variableGroups", `${base}/${(entry.before as FakeGroup).id}`, undefined, budget);
  },
  fieldPath: (scope, entry, field) => (field === "name" ? policyFieldPath(scope, "variableGroups", entry.key, "previously") : policyFieldPath(scope, "variableGroups", entry.key, field)),
});

/** An org-scope cycle that only reads: `agentPools` at `_apis/distributedtask/pools`. */
export const fakePoolsCycle = defineCycle({
  name: "fake-pools",
  verb: "org-unit",
  scopeKind: "org",
  ownedTypes: [],
  buildDesired: (scope) => scope.config.agentPools,
  fetchLive: ({ client, budget }) => client.list<{ name: string }>("agentPools", "_apis/distributedtask/pools", budget),
  diff: () => ({ entries: [], managedCounts: {} }),
  apply: async () => {},
  fieldPath: () => undefined,
});
