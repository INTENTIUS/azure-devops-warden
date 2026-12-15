/**
 * The `pipeline-permissions` cycle: which pipelines may use a protected
 * resource. The permission is declared on the resource it protects, as
 * `pipelines` on a service connection, an environment, a variable group, an
 * agent queue or a repository.
 *
 *   GET   {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}   read
 *   PATCH {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}   write, body { allPipelines, pipelines }
 *
 * The area is a preview API (see the client's version table). The `resourceType` values sent are
 * `endpoint`, `environment`, `variablegroup`, `queue` and `repository`; CYCLES.md
 * says where each was confirmed. A repository's resource id is
 * `{projectId}.{repositoryId}`.
 *
 * `pipelines: "all"` opens the resource to every pipeline. A list sets
 * `allPipelines.authorized` to false and authorizes exactly the named
 * pipelines: a live pipeline the list leaves out is de-authorized in the same
 * write. The cycle never deletes anything, so `owned` has no say here; an
 * absent `pipelines` field leaves the resource alone.
 *
 * Resources are found by name through the lookups their own cycles share, and
 * pipeline names resolve to build definition ids through the same
 * `buildDefinitions` read the policy cycles use. A pipeline name that matches
 * nothing (or several pipelines) is an error naming it; that resource is left
 * out of the plan and the others still reconcile. A resource that does not
 * exist yet is reported in a warning and picked up once the cycle that creates
 * it has run, since this cycle runs after them.
 */

import type { ChangeSetEntry, FieldChange, RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import type { OwnedType } from "../config/types.js";
import { listServiceEndpoints, serviceConnectionId } from "./_connections.js";
import { environmentId, listEnvironments } from "./_environments.js";
import { definitions, pipelineNameFor, resolveDeclaredPipeline, type Definition } from "./_policies.js";
import { defineCycle, deepEqual, isNotFound, policyFieldPath } from "./_shared.js";
import { listVariableGroups, variableGroupId } from "./_variable-groups.js";
import { listAgentPools } from "./agent-pools.js";
import { agentQueueId, readQueues } from "./agent-queues.js";

const RESOURCE_TYPE: OwnedType = "pipeline-permission";

/** The resource kinds a policy can attach `pipelines` to. */
type Kind = "service-connection" | "environment" | "variable-group" | "agent-queue" | "repository";

interface KindSpec {
  /** The policy section the resources are declared in. */
  section: "serviceConnections" | "environments" | "variableGroups" | "agentQueues" | "repos";
  /** The `resourceType` path segment. */
  apiType: string;
  /** What the plan calls it. */
  label: string;
  /** The id the permission API addresses the resource by. */
  id(client: AzureDevOpsClient, project: string, name: string, budget: RateBudget): Promise<string>;
}

const KINDS: Record<Kind, KindSpec> = {
  "service-connection": { section: "serviceConnections", apiType: "endpoint", label: "service connection", id: serviceConnectionId },
  environment: { section: "environments", apiType: "environment", label: "environment", id: async (c, p, n, b) => String(await environmentId(c, p, n, b)) },
  "variable-group": { section: "variableGroups", apiType: "variablegroup", label: "variable group", id: async (c, p, n, b) => String(await variableGroupId(c, p, n, b)) },
  "agent-queue": { section: "agentQueues", apiType: "queue", label: "agent queue", id: async (c, p, n, b) => String(await agentQueueId(c, p, n, b)) },
  // The permission API names a repository `{projectId}.{repositoryId}`.
  repository: { section: "repos", apiType: "repository", label: "repository", id: async (c, p, n, b) => `${await c.projectId(p, b)}.${await c.repositoryId(p, n, b)}` },
};
const KIND_ORDER = Object.keys(KINDS) as Kind[];

/** One resource with a declared `pipelines`. */
export interface DesiredPermission {
  kind: Kind;
  name: string;
  /** `"all"` or the pipeline names as the policy wrote them. */
  access: "all" | string[];
}

interface ApiPermissions {
  allPipelines?: { authorized?: boolean };
  pipelines?: Array<{ id: number; authorized?: boolean }>;
}

/** What `fetchLive` knows about one declared resource. */
export interface LivePermission {
  /** False when the resource, or its project, is not there yet. */
  exists: boolean;
  /** The `resourceType` path segment and the resource id the API takes. Never compared or printed. */
  apiType: string;
  resourceId: string;
  allPipelines: boolean;
  /** Definition ids authorized one by one, sorted. */
  authorizedIds: number[];
  /** The declared names resolved to definition ids, sorted; set for a list. */
  wantedIds?: number[];
  /** Why a declared name did not resolve. */
  error?: string;
  /** Declared pipelines the `pipelines` cycle has yet to create, left out of `wantedIds` until they exist. */
  planned?: string[];
}

export interface LivePermissions {
  resources: Map<string, LivePermission>;
  /** Definition id to pipeline name, for plan lines. */
  names: Map<number, string>;
}

const keyOf = (kind: Kind, name: string): string => `${kind}/${name}`;
const byNumber = (a: number, b: number): number => a - b;
const byText = (a: string, b: string): number => a.toLowerCase().localeCompare(b.toLowerCase());

function path(project: string, apiType: string, resourceId: string): string {
  return projectPath(project, `_apis/pipelines/pipelinepermissions/${apiType}/${encodeURIComponent(resourceId)}`);
}

/** The ids and names a plan shows for `ids`. */
function namesOf(ids: readonly number[], names: ReadonlyMap<number, string>): string[] {
  return ids.map((id) => names.get(id) ?? `#${id}`).sort(byText);
}

export const pipelinePermissionsCycle = defineCycle({
  name: "pipeline-permissions",
  verb: "identity-assignment",
  scopeKind: "project",
  ownedTypes: [],

  buildDesired(scope) {
    const out: Record<string, DesiredPermission> = {};
    for (const kind of KIND_ORDER) {
      const section = scope.config[KINDS[kind].section] as Record<string, { pipelines?: "all" | string[] }> | undefined;
      for (const [name, r] of Object.entries(section ?? {})) {
        if (r.pipelines === undefined) continue;
        out[keyOf(kind, name)] = { kind, name, access: r.pipelines === "all" ? "all" : [...r.pipelines] };
      }
    }
    return Object.keys(out).length === 0 ? undefined : out;
  },

  async fetchLive({ client, scope, budget }, desired): Promise<LivePermissions> {
    const resources = new Map<string, LivePermission>();
    for (const [key, d] of Object.entries(desired)) {
      const spec = KINDS[d.kind];
      let resourceId: string;
      try {
        resourceId = await spec.id(client, scope.project, d.name, budget);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        resources.set(key, { exists: false, apiType: spec.apiType, resourceId: "", allPipelines: false, authorizedIds: [] });
        continue;
      }
      const live: LivePermission = { exists: true, apiType: spec.apiType, resourceId, allPipelines: false, authorizedIds: [] };
      try {
        const body = await client.get<ApiPermissions>("pipelinePermissions", path(scope.project, spec.apiType, resourceId), budget);
        live.allPipelines = body.allPipelines?.authorized === true;
        live.authorizedIds = (body.pipelines ?? []).filter((p) => p.authorized === true).map((p) => p.id).sort(byNumber);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        live.exists = false;
      }
      resources.set(key, live);
    }

    // Pipeline names resolve through the build definitions, read once per run.
    const needDefinitions = Object.values(desired).some((d) => d.access !== "all" && d.access.length > 0) || [...resources.values()].some((l) => l.authorizedIds.length > 0);
    const names = new Map<number, string>();
    let defs: Definition[] = [];
    if (needDefinitions) {
      try {
        defs = await definitions(client, scope.project, budget);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      for (const d of defs) names.set(d.id, d.name);
    }
    for (const [key, d] of Object.entries(desired)) {
      const live = resources.get(key)!;
      if (d.access === "all") continue;
      const ids = new Set<number>();
      const problems: string[] = [];
      const planned: string[] = [];
      for (const name of d.access) {
        const r = resolveDeclaredPipeline(defs, name, scope);
        if ("ok" in r) ids.add(r.ok.id);
        else if ("planned" in r) planned.push(r.planned);
        else problems.push(r.error);
      }
      if (problems.length > 0) live.error = problems.join("; ");
      if (planned.length > 0) live.planned = planned;
      live.wantedIds = [...ids].sort(byNumber);
    }
    return { resources, names };
  },

  diff(desired, live) {
    const entries: ChangeSetEntry[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    for (const [key, d] of Object.entries(desired)) {
      const l = live.resources.get(key);
      const label = `${KINDS[d.kind].label} '${d.name}'`;
      if (l === undefined || !l.exists) {
        warnings.push(`${label} does not exist yet; its pipeline permissions are planned once it does`);
        continue;
      }
      if (l.error !== undefined) {
        errors.push(`${label}: ${l.error}`);
        continue;
      }
      for (const p of l.planned ?? []) warnings.push(`${label}: ${p}`);
      const fields: FieldChange[] = [];
      let wantAll = true;
      let wantedIds: number[] = [];
      if (d.access === "all") {
        if (!l.allPipelines) fields.push({ field: "allPipelines", before: false, after: true });
      } else {
        wantAll = false;
        wantedIds = l.wantedIds ?? [];
        if (l.allPipelines) {
          fields.push({ field: "allPipelines", before: true, after: false });
          warnings.push(`${label} is open to all pipelines and the policy lists pipelines: open access is being closed`);
        }
        if (!deepEqual(wantedIds, l.authorizedIds)) {
          fields.push({ field: "pipelines", before: namesOf(l.authorizedIds, live.names), after: namesOf(wantedIds, live.names) });
        }
      }
      if (fields.length === 0) continue;
      entries.push({
        kind: "update",
        resourceType: RESOURCE_TYPE,
        key,
        before: { apiType: l.apiType, resourceId: l.resourceId, allPipelines: l.allPipelines, ids: l.authorizedIds },
        after: { allPipelines: wantAll, ids: wantedIds },
        fields,
      });
    }
    return { entries, managedCounts: {}, warnings, errors };
  },

  async apply({ client, scope, budget }, entry) {
    if (entry.kind !== "update") return;
    const before = entry.before as { apiType: string; resourceId: string; allPipelines: boolean; ids: number[] };
    const after = entry.after as { allPipelines: boolean; ids: number[] };
    const changed = new Set((entry.fields ?? []).map((f) => f.field));
    const body: { allPipelines?: { authorized: boolean }; pipelines?: Array<{ id: number; authorized: boolean }> } = {};
    if (changed.has("allPipelines")) body.allPipelines = { authorized: after.allPipelines };
    if (changed.has("pipelines")) {
      const had = new Set(before.ids);
      const want = new Set(after.ids);
      body.pipelines = [
        ...after.ids.filter((id) => !had.has(id)).map((id) => ({ id, authorized: true })),
        ...before.ids.filter((id) => !want.has(id)).map((id) => ({ id, authorized: false })),
      ];
    }
    await client.send("PATCH", "pipelinePermissions", path(scope.project, before.apiType, before.resourceId), body, budget);
  },

  /**
   * The `pipelines` of every resource the other cycles write in a dump, so
   * the sections merge: `"all"` for an open resource, else the names of the
   * authorized pipelines (an empty list for a closed one). Left out, as the
   * other dumps leave them out: variable groups that are not `Vsts` and
   * queues of a hosted or autoProvision pool. A resource with an authorized
   * pipeline that has no name resolving back to it is written without
   * `pipelines` and named in a note.
   */
  async dump({ client, scope, budget }) {
    const project = scope.project;
    const found: Array<{ kind: Kind; name: string; id: string }> = [];
    for (const e of await listServiceEndpoints(client, project, budget)) found.push({ kind: "service-connection", name: e.name, id: e.id });
    for (const e of await listEnvironments(client, project, budget)) found.push({ kind: "environment", name: e.name, id: String(e.id) });
    for (const g of await listVariableGroups(client, project, budget)) {
      if ((g.type ?? "Vsts") === "Vsts") found.push({ kind: "variable-group", name: g.name, id: String(g.id) });
    }
    const autoProvisioned = new Set((await listAgentPools(client, budget)).filter((p) => p.autoProvision === true).map((p) => p.name.toLowerCase()));
    for (const q of await readQueues(client, project, budget)) {
      const pool = q.pool?.name ?? q.name;
      if (q.pool?.isHosted === true || autoProvisioned.has(pool.toLowerCase())) continue;
      found.push({ kind: "agent-queue", name: pool, id: String(q.id) });
    }
    const repos = await client.list<{ id: string; name: string }>("repositories", projectPath(project, "_apis/git/repositories"), budget);
    if (repos.length > 0) {
      const projectId = await client.projectId(project, budget);
      for (const r of repos) found.push({ kind: "repository", name: r.name, id: `${projectId}.${r.id}` });
    }

    const defs = await definitions(client, project, budget);
    const config: Record<string, Record<string, { pipelines: "all" | string[] }>> = {};
    const notes: string[] = [];
    for (const f of found) {
      const spec = KINDS[f.kind];
      let body: ApiPermissions;
      try {
        body = await client.get<ApiPermissions>("pipelinePermissions", path(project, spec.apiType, f.id), budget);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        continue;
      }
      let pipelines: "all" | string[];
      if (body.allPipelines?.authorized === true) {
        pipelines = "all";
      } else {
        const ids = (body.pipelines ?? []).filter((p) => p.authorized === true).map((p) => p.id);
        const names = ids.map((id) => pipelineNameFor(defs, id, project));
        if (names.some((n) => n === undefined)) {
          notes.push(`${spec.label} ${f.name}: an authorized pipeline has no name that resolves to it alone, so its pipelines are not written`);
          continue;
        }
        pipelines = (names as string[]).sort(byText);
      }
      (config[spec.section] ??= {})[f.name] = { pipelines };
    }
    return { config, notes };
  },

  fieldPath(scope, entry) {
    const slash = entry.key.indexOf("/");
    const kind = entry.key.slice(0, slash) as Kind;
    const spec = KINDS[kind];
    if (spec === undefined) return undefined;
    return policyFieldPath(scope, spec.section, entry.key.slice(slash + 1), "pipelines");
  },
});
