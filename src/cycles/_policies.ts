/**
 * What the `branch-policies` and `repo-policies` cycles share: both reconcile
 * policy configurations, which have no name, so both match a declared entry to
 * a live configuration on the natural key in `config/policy-key.ts`.
 *
 *   GET    {project}/_apis/policy/types                    type ids, once per project per run
 *   GET    {project}/_apis/policy/configurations           every configuration (continuation token)
 *   POST   {project}/_apis/policy/configurations           create
 *   PUT    {project}/_apis/policy/configurations/{id}      update: the whole configuration
 *   DELETE {project}/_apis/policy/configurations/{id}      delete, only where `owned` lists the type
 *   GET    {project}/_apis/git/repositories                repository names to ids
 *   GET    {project}/_apis/build/definitions               pipeline names to definition ids (build validation only)
 *   GET    _apis/identities (vssps)                        reviewer names to ids, and ids to names (required reviewers only)
 *
 * Policy type ids are never written in this code: each type is found in
 * `policy/types` by its display name.
 *
 * Matching, for each base key: one declared entry and one live configuration
 * match, and any other difference is an update. When either side holds more
 * than one, the group is split on the type's discriminators in order (path
 * filters, then the reviewer set); entries still tied are duplicates. Two live
 * configurations on one full key are an ambiguity and neither is written.
 *
 * Left alone: a configuration with `isDeleted`; one with more than one scope
 * entry (reported by id, never matched, written or deleted); one with
 * `isEnterpriseManaged` (matched, never written or deleted, and reported when
 * the policy declares its key and asks for a change).
 */

import { deepEqual, type ChangeSetEntry, type FieldChange, type RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient, RateLimitState } from "../auth/client.js";
import { projectPath } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { GovernanceConfigError } from "../config/errors.js";
import type { ProjectScope } from "../config/scopes.js";
import { declaredPipeline, splitPipelineRef } from "./_pipelines.js";
import {
  DISCRIMINATOR_NAMES,
  TYPE_FIELDS,
  branchPolicyKeys,
  branchSegment,
  discriminatorCount,
  keyAt,
  matchKindOf,
  policyKeys,
  refNameOf,
  repoPolicyKeys,
  statusTarget,
  type KeyParts,
  type MatchKind,
  type PolicyType,
} from "../config/policy-key.js";
import type { CycleContext, CycleDiff, DiffContext } from "../reconcile/cycle.js";
import { isNotFound, policyFieldPath } from "./_shared.js";
import { writableIdentityNames } from "./_identities.js";

// ---------------------------------------------------------------------------
// The types
// ---------------------------------------------------------------------------

/**
 * The display names `policy/types` gives each type, compared without regard
 * to case. The reference's samples name the minimum reviewers type "Minimum
 * approval count"; the service names it "Minimum number of reviewers".
 */
export const TYPE_DISPLAY_NAMES: Readonly<Record<PolicyType, readonly string[]>> = {
  "minimum-reviewers": ["Minimum number of reviewers", "Minimum approval count"],
  "build-validation": ["Build"],
  "required-reviewers": ["Required reviewers"],
  "comment-resolution": ["Comment requirements"],
  "work-item-linking": ["Work item linking"],
  "merge-strategy": ["Require a merge strategy"],
  "status-check": ["Status"],
  "case-enforcement": ["Git repository settings"],
  "maximum-file-size": ["File size restriction"],
  "path-length": ["Path Length restriction"],
  "reserved-names": ["Reserved names restriction"],
};

/** Policy fields stored under another name in `settings`. The rest keep their name. */
const API_KEY: Readonly<Record<string, string>> = {
  pipeline: "buildDefinitionId",
  reviewers: "requiredReviewerIds",
  pathFilters: "filenamePatterns",
};
const apiKeyOf = (field: string): string => API_KEY[field] ?? field;

/** Fields that are part of the key: matched, never compared. */
const KEY_FIELDS = new Set(["type", "refName", "matchKind", "pipeline", "statusName", "statusGenre"]);

export interface PolicyCycleSpec {
  name: "branch-policies" | "repo-policies";
  resourceType: "branch-policy" | "repo-policy";
  section: "branchPolicies" | "repoPolicies";
  types: readonly PolicyType[];
  /** True for branch policies, whose scope names a branch. */
  branchScoped: boolean;
}

// ---------------------------------------------------------------------------
// Desired
// ---------------------------------------------------------------------------

/** One declared entry. Names only; ids are found on read. */
export interface DesiredPolicy {
  /** `<repo or *>/<policy key>`: the change's key and the tail of its graph node id. */
  key: string;
  /** The repository as the policy names it; absent for a project-wide entry. */
  repo?: string;
  /** Position in its list, for the policy path of a field. */
  index: number;
  type: PolicyType;
  matchKind?: MatchKind;
  refName?: string;
  /** The declared fields under the policy's names, `refName` normalised. What a create sends and a plan line shows. */
  view: Record<string, unknown>;
}

export interface DesiredPolicies {
  items: DesiredPolicy[];
  /** True when the project declares the section itself: its project-wide configurations are in reach of `owned`. */
  projectWide: boolean;
  /** Repositories that declare the section: their configurations are in reach of `owned`. */
  repos: string[];
}

type Obj = Record<string, unknown>;

export function buildDesiredPolicies(spec: PolicyCycleSpec, scope: ProjectScope): DesiredPolicies | undefined {
  const items: DesiredPolicy[] = [];
  const repos: string[] = [];
  const add = (list: unknown, repo: string | undefined) => {
    const entries = (Array.isArray(list) ? list : []) as Obj[];
    const keys = spec.branchScoped ? branchPolicyKeys(entries) : repoPolicyKeys(entries);
    entries.forEach((e, index) => {
      const view: Obj = {};
      for (const [k, v] of Object.entries(e)) if (v !== undefined) view[k] = v;
      const item: DesiredPolicy = { key: `${repo ?? "*"}/${keys[index]}`, repo, index, type: e.type as PolicyType, view };
      if (spec.branchScoped) {
        item.matchKind = matchKindOf(e.matchKind);
        if (item.matchKind !== "defaultbranch" && typeof e.refName === "string") {
          item.refName = refNameOf(e.refName);
          view.refName = item.refName;
        }
      }
      items.push(item);
    });
  };
  const own = scope.config[spec.section];
  if (own !== undefined) add(own, undefined);
  for (const [name, repo] of Object.entries(scope.config.repos ?? {})) {
    if (repo[spec.section] === undefined) continue;
    repos.push(name);
    add(repo[spec.section], name);
  }
  if (own === undefined && repos.length === 0) return undefined;
  return { items, projectWide: own !== undefined, repos };
}

/** The policy path of a field of the entry with `key`. */
export function policyFieldPathOf(spec: PolicyCycleSpec, scope: ProjectScope, key: string, field: string): string | undefined {
  const d = buildDesiredPolicies(spec, scope)?.items.find((i) => i.key === key);
  if (!d) return undefined;
  return d.repo === undefined
    ? policyFieldPath(scope, spec.section, d.index, field)
    : policyFieldPath(scope, "repos", d.repo, spec.section, d.index, field);
}

// ---------------------------------------------------------------------------
// Live
// ---------------------------------------------------------------------------

interface ApiScope {
  repositoryId?: string | null;
  refName?: string;
  matchKind?: string;
}

export interface ApiPolicyConfiguration {
  id: number;
  type: { id: string; displayName?: string };
  isEnabled?: boolean;
  isBlocking?: boolean;
  isDeleted?: boolean;
  isEnterpriseManaged?: boolean;
  settings?: Obj & { scope?: ApiScope[] };
}

/** One live configuration, read into the policy's names. `id`, `typeId` and `settings` ride along for the write and are never compared. */
export interface LivePolicy {
  id: number;
  typeId: string;
  type: PolicyType;
  repositoryId: string | null;
  refName?: string;
  matchKind?: string;
  isEnterpriseManaged: boolean;
  isEnabled?: boolean;
  isBlocking?: boolean;
  /** The settings as the service returned them, key casing included. */
  settings: Obj;
  buildDefinitionId?: number;
  reviewerIds: string[];
  pathFilters: string[];
  statusTarget?: string;
}

export interface Definition {
  id: number;
  name: string;
  path?: string;
}

interface ApiIdentity {
  id: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  properties?: Record<string, { $value?: unknown } | undefined>;
}

interface Identity {
  id: string;
  name: string;
}

/** A name the policy gives, resolved to an id or to the reason it is not one. */
export type Resolved<T> = { ok: T } | { error: string };

export interface LivePolicies {
  /** False when the project is not there yet (a dry run before it is created): nothing is live and type ids are found at apply. */
  projectExists: boolean;
  /** Our type name to the type id `policy/types` gives. */
  typeIds: Map<PolicyType, string>;
  configs: LivePolicy[];
  /** Ids of configurations with more than one scope entry, with their type's display name. */
  multiScope: Array<{ id: number; typeName: string; scopes: number }>;
  repoIdByName: Map<string, string>;
  repoNameById: Map<string, string>;
  pipelines: Map<string, PipelineResolution>;
  definitionNames: Map<number, string>;
  reviewers: Map<string, Resolved<Identity>>;
  identityNames: Map<string, string>;
}

// ---------------------------------------------------------------------------
// One read per run of what does not change during it
// ---------------------------------------------------------------------------

interface RunCache {
  types: Map<string, Promise<Map<PolicyType, string>>>;
  definitions: Map<string, Promise<Definition[]>>;
  identities: Map<string, Promise<Identity[]>>;
}

/**
 * Keyed on the client's rate-limit state: one object per client, shared by the
 * read-only view `fetchLive` gets and the full client `apply` gets, so a run
 * reads the types and names once whichever cycle asks first.
 */
const caches = new WeakMap<RateLimitState, RunCache>();
function runCache(client: AzureDevOpsClient): RunCache {
  let c = caches.get(client.rateLimit);
  if (!c) caches.set(client.rateLimit, (c = { types: new Map(), definitions: new Map(), identities: new Map() }));
  return c;
}

function once<T>(map: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  let p = map.get(key);
  if (!p) {
    p = read();
    map.set(key, p);
    // A failed read is not kept, so the next asker reads again.
    p.catch(() => map.delete(key));
  }
  return p;
}

/** Our type names to the type ids of the project's `policy/types`, read once per project per run. */
export function policyTypeIds(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<Map<PolicyType, string>> {
  return once(runCache(client).types, project.toLowerCase(), async () => {
    const types = await client.list<{ id: string; displayName?: string }>("policyTypes", projectPath(project, "_apis/policy/types"), budget);
    const byName = new Map(types.map((t) => [(t.displayName ?? "").toLowerCase(), t.id]));
    const out = new Map<PolicyType, string>();
    for (const [type, names] of Object.entries(TYPE_DISPLAY_NAMES) as Array<[PolicyType, readonly string[]]>) {
      const id = names.map((n) => byName.get(n.toLowerCase())).find((x) => x !== undefined);
      if (id !== undefined) out.set(type, id);
    }
    return out;
  });
}

/** Drop the run's read of a project's build definitions, after the `pipelines` cycle writes one, so the next asker reads again. */
export function forgetDefinitions(client: AzureDevOpsClient, project: string): void {
  runCache(client).definitions.delete(project.toLowerCase());
}

export function definitions(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<Definition[]> {
  return once(runCache(client).definitions, project.toLowerCase(), () =>
    client.list<Definition>("buildDefinitions", projectPath(project, "_apis/build/definitions"), budget),
  );
}

export const fullPipelineName = (d: Definition): string => `${(d.path ?? "\\").replace(/\\+$/, "")}\\${d.name}`;

export function resolvePipeline(defs: Definition[], name: string, project: string): Resolved<Definition> {
  const lower = name.toLowerCase();
  const hits = name.includes("\\")
    ? defs.filter((d) => fullPipelineName(d).toLowerCase() === (lower.startsWith("\\") ? lower : `\\${lower}`))
    : defs.filter((d) => d.name.toLowerCase() === lower);
  if (hits.length === 1) return { ok: hits[0] };
  if (hits.length === 0) return { error: `pipeline '${name}' was not found in project '${project}'` };
  return { error: `pipeline '${name}' names ${hits.length} pipelines in project '${project}'; give it with its folder, as ${fullPipelineName(hits[0])}` };
}

/** A name resolved, or a pipeline the policy's `pipelines` section declares and the `pipelines` cycle has yet to create. */
export type PipelineResolution = Resolved<Definition> | { planned: string };

/**
 * `resolvePipeline`, aware of the policy's `pipelines` section. The
 * `pipelines` cycle runs first in an apply, so in a dry run a pipeline it is
 * about to rename or move resolves to the live definition it will write (the
 * id does not change), and one it is about to create is planned rather than
 * an error.
 */
export function resolveDeclaredPipeline(defs: Definition[], name: string, scope: ProjectScope): PipelineResolution {
  const r = resolvePipeline(defs, name, scope.project);
  if ("ok" in r) return r;
  const declared = declaredPipeline(scope, name);
  if (declared === undefined) return r;
  for (const ref of [declared.key, declared.config.previously]) {
    if (ref === undefined) continue;
    const hit = resolvePipeline(defs, ref, scope.project);
    if ("ok" in hit) return hit;
  }
  const bare = splitPipelineRef(name).name.toLowerCase();
  if (defs.some((d) => d.name.toLowerCase() === bare)) return r;
  return { planned: `pipeline '${name}' does not exist yet; the pipelines cycle creates it first in an apply` };
}

const identityProp = (i: ApiIdentity, key: string): string | undefined => {
  const v = i.properties?.[key]?.$value;
  return typeof v === "string" && v !== "" ? v : undefined;
};
const identityDisplay = (i: ApiIdentity): string => i.customDisplayName || i.providerDisplayName || identityProp(i, "Account") || i.id;
function identityNamesOf(i: ApiIdentity): string[] {
  const provider = i.providerDisplayName;
  const unscoped = provider?.includes("\\") ? provider.slice(provider.lastIndexOf("\\") + 1) : undefined;
  return [provider, i.customDisplayName, unscoped, identityProp(i, "Account"), identityProp(i, "Mail")]
    .filter((n): n is string => !!n)
    .map((n) => n.toLowerCase());
}

/** The identities a reviewer name matches: the display name, the account or mail, or a group's name without its `[scope]\` prefix. */
function searchIdentity(client: AzureDevOpsClient, name: string, budget: RateBudget): Promise<Identity[]> {
  return once(runCache(client).identities, name.toLowerCase(), async () => {
    const found = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
      searchFilter: "General",
      filterValue: name,
      queryMembership: "None",
    });
    const list = Array.isArray(found) ? found : (found.value ?? []);
    const seen = new Map<string, Identity>();
    for (const i of list) if (identityNamesOf(i).includes(name.toLowerCase())) seen.set(i.id, { id: i.id, name: identityDisplay(i) });
    return [...seen.values()];
  });
}

function resolveReviewer(hits: Identity[], name: string, org: string): Resolved<Identity> {
  if (hits.length === 1) return { ok: hits[0] };
  if (hits.length === 0) return { error: `reviewer '${name}' matches no user or group in organization '${org}'` };
  return { error: `reviewer '${name}' matches ${hits.length} identities in organization '${org}'; use a name that matches one` };
}

// ---------------------------------------------------------------------------
// fetchLive
// ---------------------------------------------------------------------------

/** Read a settings value without regard to the key's case: the reference's samples spell some keys two ways. */
export function settingOf(settings: Obj, key: string): unknown {
  if (key in settings) return settings[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(settings)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export async function fetchLivePolicies(spec: PolicyCycleSpec, ctx: CycleContext<"project">, desired: DesiredPolicies): Promise<LivePolicies> {
  const { client, scope, budget } = ctx;
  const live: LivePolicies = {
    projectExists: true,
    typeIds: new Map(),
    configs: [],
    multiScope: [],
    repoIdByName: new Map(),
    repoNameById: new Map(),
    pipelines: new Map(),
    definitionNames: new Map(),
    reviewers: new Map(),
    identityNames: new Map(),
  };

  // The project, under its declared name, under its former name before a rename, or not yet there before a create.
  let project = scope.project;
  try {
    live.typeIds = await policyTypeIds(client, project, budget);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    let found = false;
    if (scope.previously !== undefined) {
      try {
        live.typeIds = await policyTypeIds(client, scope.previously, budget);
        project = scope.previously;
        found = true;
      } catch (err2) {
        if (!isNotFound(err2)) throw err2;
      }
    }
    if (!found) {
      if (scope.config.create !== true && scope.previously === undefined) {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", "_apis/policy/types");
      }
      live.projectExists = false;
    }
  }

  const wanted = new Set(spec.types.map((t) => live.typeIds.get(t)).filter((x): x is string => x !== undefined));
  const typeById = new Map([...live.typeIds].map(([t, id]) => [id, t]));

  if (live.projectExists) {
    const repos = await client.list<{ id: string; name: string }>("repositories", projectPath(project, "_apis/git/repositories"), budget);
    for (const r of repos) {
      live.repoIdByName.set(r.name.toLowerCase(), r.id);
      live.repoNameById.set(r.id, r.name);
    }
    const configs = await client.list<ApiPolicyConfiguration>("policyConfigurations", projectPath(project, "_apis/policy/configurations"), budget);
    for (const c of configs) {
      if (c.isDeleted === true || !wanted.has(c.type?.id)) continue;
      const settings = (c.settings ?? {}) as Obj;
      const scopes = Array.isArray(settings.scope) ? (settings.scope as ApiScope[]) : [];
      if (scopes.length !== 1) {
        live.multiScope.push({ id: c.id, typeName: c.type.displayName ?? typeById.get(c.type.id)!, scopes: scopes.length });
        continue;
      }
      const s = scopes[0];
      const type = typeById.get(c.type.id)!;
      const definition = settingOf(settings, "buildDefinitionId");
      live.configs.push({
        id: c.id,
        typeId: c.type.id,
        type,
        repositoryId: typeof s.repositoryId === "string" && s.repositoryId !== "" ? s.repositoryId : null,
        refName: typeof s.refName === "string" ? s.refName : undefined,
        matchKind: typeof s.matchKind === "string" ? s.matchKind.toLowerCase() : undefined,
        isEnterpriseManaged: c.isEnterpriseManaged === true,
        isEnabled: c.isEnabled,
        isBlocking: c.isBlocking,
        settings,
        buildDefinitionId: typeof definition === "number" ? definition : undefined,
        reviewerIds: stringList(settingOf(settings, "requiredReviewerIds")),
        pathFilters: stringList(settingOf(settings, "filenamePatterns")),
        statusTarget: type === "status-check" ? statusTarget(settingOf(settings, "statusGenre"), settingOf(settings, "statusName")) : undefined,
      });
    }
  }

  // Pipelines, read only when a build validation policy is declared or live.
  const declaredPipelines = desired.items.filter((d) => d.type === "build-validation" && typeof d.view.pipeline === "string").map((d) => d.view.pipeline as string);
  const livePipelines = live.configs.some((c) => c.type === "build-validation");
  if ((declaredPipelines.length > 0 || livePipelines) && live.projectExists) {
    const defs = await definitions(client, project, budget);
    for (const d of defs) live.definitionNames.set(d.id, d.name);
    for (const name of declaredPipelines) live.pipelines.set(name.toLowerCase(), resolveDeclaredPipeline(defs, name, scope));
  } else {
    for (const name of declaredPipelines) live.pipelines.set(name.toLowerCase(), { error: `pipeline '${name}' was not found in project '${scope.project}', which does not exist yet` });
  }

  // Reviewers by name, then the names of live reviewers the policy does not name.
  const declaredReviewers = new Set(desired.items.filter((d) => d.type === "required-reviewers").flatMap((d) => stringList(d.view.reviewers)));
  for (const name of declaredReviewers) {
    if (live.reviewers.has(name.toLowerCase())) continue;
    live.reviewers.set(name.toLowerCase(), resolveReviewer(await searchIdentity(client, name, budget), name, client.organization));
  }
  for (const r of live.reviewers.values()) if ("ok" in r) live.identityNames.set(r.ok.id, r.ok.name);
  const unknownIds = [...new Set(live.configs.flatMap((c) => c.reviewerIds))].filter((id) => !live.identityNames.has(id));
  if (unknownIds.length > 0) {
    const found = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
      identityIds: unknownIds.join(","),
      queryMembership: "None",
    });
    for (const i of Array.isArray(found) ? found : (found.value ?? [])) live.identityNames.set(i.id, identityDisplay(i));
  }
  return live;
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

/** One declared entry with its names resolved. */
interface Ready {
  d: DesiredPolicy;
  repoCmp: string;
  base: string;
  disc: string[];
  pipelineId?: number;
  reviewerIds: string[];
}

interface LiveItem {
  l: LivePolicy;
  repoCmp: string;
  base: string;
  disc: string[];
}

const branchCmp = (matchKind: string | undefined, refName: string | undefined): string =>
  (matchKind ?? "exact") === "defaultbranch" ? "<default>" : `${matchKind ?? "exact"}|${refName ?? ""}`;
const sortedIds = (ids: readonly string[]): string => [...ids].map((i) => i.toLowerCase()).sort().join(",");

/** The live configuration under the policy's names: what a plan line compares and shows. */
function liveView(l: LivePolicy, live: LivePolicies): Obj {
  const v: Obj = {};
  if (l.isEnabled !== undefined) v.isEnabled = l.isEnabled;
  if (l.isBlocking !== undefined) v.isBlocking = l.isBlocking;
  for (const field of TYPE_FIELDS[l.type]) {
    if (field === "pipeline") v.pipeline = l.buildDefinitionId === undefined ? undefined : (live.definitionNames.get(l.buildDefinitionId) ?? `#${l.buildDefinitionId}`);
    else if (field === "reviewers") v.reviewers = sortNames(l.reviewerIds.map((id) => live.identityNames.get(id) ?? id));
    else if (field === "pathFilters") v.pathFilters = settingOf(l.settings, "filenamePatterns") === undefined ? undefined : l.pathFilters;
    else v[field] = settingOf(l.settings, apiKeyOf(field));
  }
  return v;
}

/** A change's `before`: the live view, and the id, type id and settings the write needs. Never printed. */
const liveBefore = (l: LivePolicy, live: LivePolicies): Obj => ({ ...liveView(l, live), id: l.id, typeId: l.typeId, settings: l.settings });

const sortNames = (names: string[]): string[] => [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

/** The live configuration's key parts, with names for the key string. */
function liveParts(l: LivePolicy, live: LivePolicies): KeyParts {
  const parts: KeyParts = { type: l.type, paths: l.pathFilters, reviewers: l.reviewerIds.map((id) => live.identityNames.get(id) ?? id) };
  if (isBranchType(l)) parts.branch = branchSegment(l.refName, l.matchKind ?? "exact");
  if (l.type === "build-validation") parts.target = l.buildDefinitionId === undefined ? "" : (live.definitionNames.get(l.buildDefinitionId) ?? `#${l.buildDefinitionId}`);
  if (l.type === "status-check") parts.target = l.statusTarget;
  return parts;
}
const REPO_TYPES = new Set(["case-enforcement", "maximum-file-size", "path-length", "reserved-names"]);
const isBranchType = (l: { type: string }): boolean => !REPO_TYPES.has(l.type);

interface MatchResult {
  matches: Array<{ r: Ready; l: LiveItem; level: number }>;
  creates: Array<{ r: Ready; leftover: LiveItem[] }>;
  deletes: LiveItem[];
  ambiguous: Array<{ declared: Ready[]; live: LiveItem[] }>;
}

/** Match one base group, splitting on the discriminators in order. */
function matchGroup(ds: Ready[], ls: LiveItem[], level: number, max: number, out: MatchResult): void {
  if (ds.length <= 1 && ls.length <= 1) {
    if (ds.length === 1 && ls.length === 1) out.matches.push({ r: ds[0], l: ls[0], level });
    else if (ds.length === 1) out.creates.push({ r: ds[0], leftover: [] });
    else if (ls.length === 1) out.deletes.push(ls[0]);
    return;
  }
  if (level >= max) {
    // Still tied on every discriminator: the same full key on one side.
    if (ls.length > 1 || ds.length > 1) out.ambiguous.push({ declared: ds, live: ls });
    else if (ds.length === 1 && ls.length === 1) out.matches.push({ r: ds[0], l: ls[0], level });
    return;
  }
  const parts = new Map<string, { ds: Ready[]; ls: LiveItem[] }>();
  const at = (k: string) => parts.get(k) ?? (parts.set(k, { ds: [], ls: [] }), parts.get(k)!);
  for (const d of ds) at(d.disc[level]).ds.push(d);
  for (const l of ls) at(l.disc[level]).ls.push(l);
  for (const p of parts.values()) {
    const before = out.creates.length;
    matchGroup(p.ds, p.ls, level + 1, max, out);
    // A create in a group whose other live configurations stay: the plan says they keep enforcing.
    if (out.creates.length > before) {
      const leftovers = [...parts.values()].filter((q) => q !== p && q.ds.length === 0).flatMap((q) => q.ls);
      for (const c of out.creates.slice(before)) c.leftover.push(...leftovers);
    }
  }
}

export function diffPolicies(spec: PolicyCycleSpec, desired: DesiredPolicies, live: LivePolicies, ctx: DiffContext<"project">): CycleDiff {
  const entries: ChangeSetEntry[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const owned = ctx.isOwned(spec.resourceType);
  const T = spec.resourceType;

  for (const m of live.multiScope) {
    warnings.push(
      `policy configuration ${m.id} (${m.typeName}) has ${m.scopes} scope entries; the warden does not match, change or delete it. Split it into one configuration per scope to manage it`,
    );
  }

  const repoCmpOf = (repo: string | undefined): string => (repo === undefined ? "*" : (live.repoIdByName.get(repo.toLowerCase()) ?? `new:${repo.toLowerCase()}`).toLowerCase());
  const reach = new Set<string>([...(desired.projectWide ? ["*"] : []), ...desired.repos.map(repoCmpOf)]);
  // Where a declared entry could not be resolved, no configuration of its type in its list is deleted.
  const blocked = new Set<string>();

  const ready: Ready[] = [];
  for (const d of desired.items) {
    const where = `${T} ${d.key}`;
    const repoCmp = repoCmpOf(d.repo);
    let failed = false;
    if (live.projectExists && !live.typeIds.has(d.type)) {
      errors.push(`${where}: the organization's policy/types lists no type for ${d.type} (${TYPE_DISPLAY_NAMES[d.type].join(" or ")})`);
      failed = true;
    }
    let pipelineId: number | undefined;
    if (d.type === "build-validation") {
      const r = live.pipelines.get(String(d.view.pipeline).toLowerCase());
      if (r && "ok" in r) pipelineId = r.ok.id;
      else if (r && "planned" in r) warnings.push(`${where}: ${r.planned}`);
      else if (live.projectExists || r === undefined) {
        errors.push(`${where}: ${r && "error" in r ? r.error : `pipeline '${String(d.view.pipeline)}' was not resolved`}`);
        failed = true;
      }
    }
    const reviewerIds: string[] = [];
    for (const name of stringList(d.view.reviewers)) {
      const r = live.reviewers.get(name.toLowerCase());
      if (r && "ok" in r) reviewerIds.push(r.ok.id);
      else {
        errors.push(`${where}: ${r && "error" in r ? r.error : `reviewer '${name}' was not resolved`}`);
        failed = true;
      }
    }
    if (failed) {
      blocked.add(`${repoCmp}|${d.type}`);
      continue;
    }
    const target = d.type === "build-validation" ? `#${pipelineId}` : d.type === "status-check" ? statusTarget(d.view.statusGenre, d.view.statusName) : "";
    const base = spec.branchScoped ? `${repoCmp}|${d.type}|${branchCmp(d.matchKind, d.refName)}|${target}` : `${repoCmp}|${d.type}`;
    ready.push({ d, repoCmp, base, disc: [JSON.stringify(stringList(d.view.pathFilters)), sortedIds(reviewerIds)], pipelineId, reviewerIds });
  }

  const liveItems: LiveItem[] = [];
  for (const l of live.configs) {
    const repoCmp = (l.repositoryId ?? "*").toLowerCase();
    if (!reach.has(repoCmp)) continue;
    const target = l.type === "build-validation" ? `#${l.buildDefinitionId}` : l.type === "status-check" ? (l.statusTarget ?? "/") : "";
    const base = spec.branchScoped ? `${repoCmp}|${l.type}|${branchCmp(l.matchKind, l.refName)}|${target}` : `${repoCmp}|${l.type}`;
    liveItems.push({ l, repoCmp, base, disc: [JSON.stringify(l.pathFilters), sortedIds(l.reviewerIds)] });
  }

  const groups = new Map<string, { ds: Ready[]; ls: LiveItem[] }>();
  const group = (k: string) => groups.get(k) ?? (groups.set(k, { ds: [], ls: [] }), groups.get(k)!);
  for (const r of ready) group(r.base).ds.push(r);
  for (const l of liveItems) group(l.base).ls.push(l);

  const result: MatchResult = { matches: [], creates: [], deletes: [], ambiguous: [] };
  for (const g of groups.values()) {
    const type = (g.ds[0]?.d.type ?? g.ls[0]?.l.type) as string;
    matchGroup(g.ds, g.ls, 0, discriminatorCount(type), result);
  }

  // The key of a live configuration, among the live configurations of its list.
  const liveKeys = new Map<LivePolicy, string>();
  const byList = new Map<string, LiveItem[]>();
  for (const l of liveItems) byList.set(l.repoCmp, [...(byList.get(l.repoCmp) ?? []), l]);
  for (const [repoCmp, items] of byList) {
    const keys = policyKeys(items.map((i) => liveParts(i.l, live)));
    const repoName = repoCmp === "*" ? "*" : (live.repoNameById.get(items[0].l.repositoryId!) ?? items[0].l.repositoryId!);
    items.forEach((i, n) => liveKeys.set(i.l, `${repoName}/${keys[n]}`));
  }

  const deletable = (l: LiveItem): boolean => owned && !l.l.isEnterpriseManaged && !blocked.has(`${l.repoCmp}|${l.l.type}`);

  for (const { r, l, level } of result.matches) {
    const fields = compareFields(r, l.l, live);
    if (fields.length === 0) continue;
    if (l.l.isEnterpriseManaged) {
      warnings.push(`${T} ${r.d.key} is enterprise managed, so the warden does not change it; ${fields.map((f) => f.field).join(", ")} differ from the policy`);
      continue;
    }
    if (level > 0) {
      warnings.push(`${T} ${r.d.key} was matched to its live configuration on its ${DISCRIMINATOR_NAMES[level]}, since several share its type and scope`);
    }
    entries.push({ kind: "update", resourceType: T, key: r.d.key, before: liveBefore(l.l, live), after: r.d.view, fields });
  }

  for (const { r, leftover } of result.creates) {
    entries.push({ kind: "create", resourceType: T, key: r.d.key, after: createView(r.d) });
    const staying = leftover.filter((l) => !deletable(l));
    if (staying.length > 0) {
      warnings.push(
        `${T} ${r.d.key} is a new configuration beside ${staying.length === 1 ? "a live one" : `${staying.length} live ones`} of the same type and scope that the policy does not declare (${staying.map((s) => liveKeys.get(s.l)).join(", ")}); ` +
          (owned ? "the warden does not delete an enterprise managed one, so it stays and keeps enforcing" : `without ${T} in owned, ${staying.length === 1 ? "it stays" : "they stay"} and keep${staying.length === 1 ? "s" : ""} enforcing`),
      );
    }
  }

  for (const l of result.deletes) {
    if (!deletable(l)) continue;
    entries.push({ kind: "delete", resourceType: T, key: liveKeys.get(l.l)!, before: liveBefore(l.l, live) });
  }

  for (const a of result.ambiguous) {
    const key = a.declared[0]?.d.key ?? liveKeys.get(a.live[0].l)!;
    if (a.declared.length > 1) {
      errors.push(`${T} ${key}: ${a.declared.length} declared entries name the same configuration once their names are resolved, so none is written`);
    }
    if (a.live.length > 1 && (a.declared.length > 0 || owned)) {
      warnings.push(`${T} ${key}: ${a.live.length} live configurations (ids ${a.live.map((l) => l.l.id).join(", ")}) have this key, which is ambiguous, so neither is written`);
    }
  }

  const managed = liveItems.filter((l) => !l.l.isEnterpriseManaged).length;
  return { entries, managedCounts: { [T]: managed }, warnings, errors };
}

function compareFields(r: Ready, l: LivePolicy, live: LivePolicies): FieldChange[] {
  const out: FieldChange[] = [];
  const lv = liveView(l, live);
  for (const [field, after] of Object.entries(r.d.view)) {
    if (KEY_FIELDS.has(field) || after === undefined) continue;
    if (field === "reviewers") {
      if (sortedIds(r.reviewerIds) !== sortedIds(l.reviewerIds)) out.push({ field, before: lv.reviewers, after: sortNames(stringList(after)) });
      continue;
    }
    const before = field === "pathFilters" ? l.pathFilters : lv[field];
    // The service does not store a merge type that is switched off, so one read back as unset is false.
    if (l.type === "merge-strategy" && after === false && before === undefined) continue;
    if (!deepEqual(before, after)) out.push({ field, before: lv[field], after });
  }
  return out;
}

/** What a create sends, under the policy's names: the declared entry, with `isEnabled` and `isBlocking` true when left out. */
function createView(d: DesiredPolicy): Obj {
  const v: Obj = { ...d.view };
  v.isEnabled ??= true;
  v.isBlocking ??= true;
  return v;
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

function notResolved(message: string): GovernanceConfigError {
  return new GovernanceConfigError(message);
}

/** The settings a declared field sends, by its API key. */
async function settingValue(ctx: CycleContext<"project">, field: string, value: unknown): Promise<unknown> {
  const { client, scope, budget } = ctx;
  if (field === "pipeline") {
    const r = resolvePipeline(await definitions(client, scope.project, budget), String(value), scope.project);
    if ("error" in r) throw notResolved(r.error);
    return r.ok.id;
  }
  if (field === "reviewers") {
    const ids: string[] = [];
    for (const name of stringList(value)) {
      const r = resolveReviewer(await searchIdentity(client, name, budget), name, client.organization);
      if ("error" in r) throw notResolved(r.error);
      ids.push(r.ok.id);
    }
    return ids;
  }
  return value;
}

/** Set `key` in `settings`, keeping the casing the service already uses for it. */
function putSetting(settings: Obj, key: string, value: unknown): void {
  const existing = Object.keys(settings).find((k) => k.toLowerCase() === key.toLowerCase());
  settings[existing ?? key] = value;
}

/** A branch scope read back without `refName` gets it as null, since the service refuses a scope entry without it. */
function withRefName(scope: unknown): unknown {
  if (!Array.isArray(scope)) return scope;
  return scope.map((s: unknown) => (s !== null && typeof s === "object" && !("refName" in s) ? { ...(s as Obj), refName: null } : s));
}

export async function applyPolicy(spec: PolicyCycleSpec, ctx: CycleContext<"project">, entry: ChangeSetEntry): Promise<void> {
  const { client, scope, budget } = ctx;
  const base = projectPath(scope.project, "_apis/policy/configurations");
  if (entry.kind === "delete") {
    const id = (entry.before as { id: number }).id;
    await client.send("DELETE", "policyConfigurations", `${base}/${id}`, undefined, budget);
    return;
  }
  if (entry.kind === "update") {
    // The update replaces the whole configuration, so it sends every setting as it was read, with the changed fields set.
    const before = entry.before as { id: number; typeId: string; settings: Obj; isEnabled?: boolean; isBlocking?: boolean };
    const settings: Obj = { ...before.settings };
    if (spec.branchScoped) settings.scope = withRefName(settings.scope);
    let isEnabled = before.isEnabled;
    let isBlocking = before.isBlocking;
    for (const f of entry.fields ?? []) {
      if (f.field === "isEnabled") isEnabled = f.after as boolean;
      else if (f.field === "isBlocking") isBlocking = f.after as boolean;
      else putSetting(settings, apiKeyOf(f.field), await settingValue(ctx, f.field, f.after));
    }
    await client.send("PUT", "policyConfigurations", `${base}/${before.id}`, { isEnabled, isBlocking, type: { id: before.typeId }, settings }, budget);
    return;
  }
  // create
  const d = buildDesiredPolicies(spec, scope)?.items.find((i) => i.key === entry.key);
  if (!d) throw new Error(`${spec.resourceType} ${entry.key} is not in the policy`);
  const typeId = (await policyTypeIds(client, scope.project, budget)).get(d.type);
  if (typeId === undefined) throw notResolved(`the organization's policy/types lists no type for ${d.type}`);
  const repositoryId = d.repo === undefined ? null : await client.repositoryId(scope.project, d.repo, budget);
  const scopeEntry: Obj = { repositoryId };
  if (spec.branchScoped) {
    // The service refuses a branch scope without `refName` (TF402457, "Required property 'RefName' not found"),
    // so a default-branch scope sends it as null.
    if (d.matchKind === "defaultbranch") {
      scopeEntry.refName = null;
      scopeEntry.matchKind = "defaultBranch";
    } else {
      scopeEntry.refName = d.refName;
      scopeEntry.matchKind = d.matchKind;
    }
  }
  const after = entry.after as Obj;
  const settings: Obj = {};
  for (const [field, value] of Object.entries(d.view)) {
    if (field === "type" || field === "refName" || field === "matchKind" || field === "isEnabled" || field === "isBlocking" || value === undefined) continue;
    settings[apiKeyOf(field)] = await settingValue(ctx, field, value);
  }
  settings.scope = [scopeEntry];
  await client.send(
    "POST",
    "policyConfigurations",
    base,
    { isEnabled: after.isEnabled ?? true, isBlocking: after.isBlocking ?? true, type: { id: typeId }, settings },
    budget,
  );
}

/** Used by tests: the key the cycle gives a live configuration that is alone in its list. */
export const _liveKeyForTest = (l: LivePolicy, live: LivePolicies): string => keyAt(liveParts(l, live), 0);

// ---------------------------------------------------------------------------
// dump
// ---------------------------------------------------------------------------

/** What the dump of a policy section returns: the project's list and each repository's. */
export interface DumpedPolicies {
  config: { branchPolicies?: Obj[]; repoPolicies?: Obj[]; repos?: Record<string, Obj> };
  notes: string[];
}

/**
 * Every configuration of the section's types in the project, written under
 * the policy's names, with every field the type takes, so each matches its
 * live configuration on the next reconcile and nothing differs. Path filters
 * and reviewers, the discriminators of a group of several, are written
 * whenever the configuration has them.
 *
 * Left out and named in a note: a configuration with more than one scope
 * entry (by id, so it can be split by hand), an enterprise managed one, two
 * or more with the same full key (an ambiguity reconcile does not write
 * either), and one whose repository, pipeline or reviewer has no name that
 * resolves back to it alone.
 */
export async function dumpPolicies(spec: PolicyCycleSpec, ctx: CycleContext<"project">): Promise<DumpedPolicies> {
  const { client, scope, budget } = ctx;
  const notes: string[] = [];
  const live = await fetchLivePolicies(spec, ctx, { items: [], projectWide: true, repos: [] });

  for (const m of live.multiScope) {
    notes.push(`configuration ${m.id} (${m.typeName}) has ${m.scopes} scope entries; split it into one configuration per scope to manage it`);
  }

  // The full key reconcile matches on, with ids: two live configurations that share it are an ambiguity.
  const fullKey = (l: LivePolicy): string => {
    const target = l.type === "build-validation" ? `#${l.buildDefinitionId}` : l.type === "status-check" ? (l.statusTarget ?? "/") : "";
    const base = spec.branchScoped ? `${(l.repositoryId ?? "*").toLowerCase()}|${l.type}|${branchCmp(l.matchKind, l.refName)}|${target}` : `${(l.repositoryId ?? "*").toLowerCase()}|${l.type}`;
    const disc = [JSON.stringify(l.pathFilters), sortedIds(l.reviewerIds)].slice(0, discriminatorCount(l.type));
    return [base, ...disc].join("|");
  };
  const byKey = new Map<string, LivePolicy[]>();
  for (const l of live.configs) byKey.set(fullKey(l), [...(byKey.get(fullKey(l)) ?? []), l]);

  const defs = live.configs.some((c) => c.type === "build-validation") ? await definitions(client, scope.project, budget) : [];
  const reviewerNames = await writableIdentityNames(client, live.configs.flatMap((c) => c.reviewerIds), budget);

  const lists = new Map<string, Obj[]>();
  const where = (l: LivePolicy): string => `${l.repositoryId === null ? "*" : (live.repoNameById.get(l.repositoryId) ?? "a repository")}/${l.type}${l.refName ? ` on ${l.refName}` : ""}`;
  for (const l of live.configs) {
    const same = byKey.get(fullKey(l))!;
    if (same.length > 1) {
      if (same[0] === l) notes.push(`${where(l)}: ${same.length} live configurations (ids ${same.map((s) => s.id).join(", ")}) have the same key, an ambiguity reconcile does not write, so none is written`);
      continue;
    }
    if (l.isEnterpriseManaged) {
      notes.push(`${where(l)}: enterprise managed (id ${l.id}); the warden does not change or delete it`);
      continue;
    }
    const repo = l.repositoryId === null ? "*" : live.repoNameById.get(l.repositoryId);
    if (repo === undefined) {
      notes.push(`configuration ${l.id}: its repository is not in the project's repository list`);
      continue;
    }
    const entry: Obj = { type: l.type };
    if (spec.branchScoped) {
      const m = l.matchKind ?? "exact";
      if (m !== "exact" && m !== "prefix" && m !== "defaultbranch") {
        notes.push(`${where(l)}: matchKind '${l.matchKind}' is not one the policy holds`);
        continue;
      }
      if (m === "defaultbranch") entry.matchKind = "defaultBranch";
      else {
        if (m === "prefix") entry.matchKind = "prefix";
        if (l.refName !== undefined) entry.refName = l.refName.startsWith("refs/heads/") ? l.refName.slice("refs/heads/".length) : l.refName;
      }
    }
    if (typeof l.isEnabled === "boolean") entry.isEnabled = l.isEnabled;
    if (typeof l.isBlocking === "boolean") entry.isBlocking = l.isBlocking;
    let skip: string | undefined;
    for (const field of TYPE_FIELDS[l.type]) {
      if (field === "pipeline") {
        const name = l.buildDefinitionId === undefined ? undefined : pipelineNameFor(defs, l.buildDefinitionId, scope.project);
        if (name === undefined) skip = `build pipeline ${l.buildDefinitionId === undefined ? "(none set)" : `definition ${l.buildDefinitionId}`} has no name that resolves to it alone`;
        else entry.pipeline = name;
      } else if (field === "reviewers") {
        const missing = l.reviewerIds.filter((id) => !reviewerNames.has(id));
        if (missing.length > 0) skip = `${missing.length} reviewer${missing.length > 1 ? "s have" : " has"} no name that resolves to ${missing.length > 1 ? "them" : "it"} alone`;
        else entry.reviewers = sortNames(l.reviewerIds.map((id) => reviewerNames.get(id)!));
      } else if (field === "pathFilters") {
        if (settingOf(l.settings, "filenamePatterns") !== undefined && settingOf(l.settings, "filenamePatterns") !== null) entry.pathFilters = l.pathFilters;
      } else {
        const v = settingOf(l.settings, apiKeyOf(field));
        if (v !== undefined && v !== null) entry[field] = v;
      }
    }
    if (skip !== undefined) {
      notes.push(`${where(l)} (id ${l.id}) is not written: ${skip}`);
      continue;
    }
    lists.set(repo, [...(lists.get(repo) ?? []), entry]);
  }

  // Each list in key order, so two dumps of one state are the same bytes.
  const sorted = (entries: Obj[]): Obj[] => {
    const keys = spec.branchScoped ? branchPolicyKeys(entries) : repoPolicyKeys(entries);
    return entries.map((e, i) => [keys[i], e] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, e]) => e);
  };
  const config: DumpedPolicies["config"] = {};
  for (const [repo, entries] of lists) {
    if (repo === "*") config[spec.section] = sorted(entries);
    else (config.repos ??= {})[repo] = { [spec.section]: sorted(entries) };
  }
  return { config, notes };
}

/** The pipeline's name, or its folder and name when the name alone names several, as `resolvePipeline` reads it back. */
export function pipelineNameFor(defs: Definition[], id: number, project: string): string | undefined {
  const d = defs.find((x) => x.id === id);
  if (d === undefined) return undefined;
  for (const name of [d.name, fullPipelineName(d)]) {
    const r = resolvePipeline(defs, name, project);
    if ("ok" in r && r.ok.id === id) return name;
  }
  return undefined;
}
