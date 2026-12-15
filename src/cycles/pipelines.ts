/**
 * The `pipelines` cycle: a project's YAML pipelines, as build definitions.
 * It holds the definition only: its name, folder, the repository and branch
 * it reads, and the path of its YAML file.
 *
 *   GET    {project}/_apis/build/definitions?includeAllProperties=true   read, full definitions (continuation token)
 *   POST   {project}/_apis/build/definitions                             create
 *   GET    {project}/_apis/build/definitions/{id}                        the whole definition, before an update
 *   PUT    {project}/_apis/build/definitions/{id}                        update: the whole definition, with its revision
 *   DELETE {project}/_apis/build/definitions/{id}                        delete, only where `owned` lists `pipeline`
 *
 * The section is keyed by pipeline name, or by `\folder\name` when two
 * pipelines share a name. A live definition matches a key by name without
 * regard to case, and by folder when the key or `folder` gives one. A rename
 * through `previously`, and a move to another folder, keep the definition's
 * id, which is what build validation policies and pipeline permissions hold,
 * so neither needs a change after it.
 *
 * Only YAML pipelines (process type 2) are written. A classic pipeline the
 * policy names is an error naming it, and an undeclared one is never deleted,
 * whatever `owned` holds; the run says so when `owned` lists `pipeline`.
 *
 * The cycle runs after `repos`, which creates the repository a pipeline
 * reads, and before `branch-policies` and `pipeline-permissions`, which
 * resolve pipeline names to definition ids. After each write it drops the
 * run's cached definition list so those cycles read the new state.
 */

import type { ChangeSetEntry, RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { PipelineConfig } from "../config/types.js";
import { fullPipelineRef, normalFolder, splitPipelineRef } from "./_pipelines.js";
import { forgetDefinitions } from "./_policies.js";
import { declaredFieldChanges, defineCycle, diffNamed, isNotFound, policyFieldPath } from "./_shared.js";
import { branchRef } from "./repos.js";

const DEFINITIONS = "_apis/build/definitions";

/**
 * The process type of a YAML pipeline. The 7.1 reference types `process.type`
 * as an integer and lists no values; 2 is the YAML process of the Azure DevOps
 * client libraries (`ProcessType.Yaml`), where 1 is the classic designer
 * process. Not confirmed against the service by this repository's suites.
 */
export const YAML_PROCESS = 2;

/**
 * The repository type of an Azure Repos Git repository in a build definition.
 * The reference types `repository.type` as a string and lists no values;
 * `TfsGit` is the value the client libraries use. Not confirmed against the
 * service by this repository's suites.
 */
export const AZURE_REPOS_GIT = "TfsGit";

/** What the policy declares for one pipeline, with the folder and name its key gives. */
export interface DesiredPipeline {
  /** The pipeline's name: the key, or its last part when the key has a folder. */
  name: string;
  previously?: string;
  /** `\` or `\folder`. From the key when it has one, else from `folder`. */
  folder?: string;
  repository?: string;
  /** `refs/heads/main`. */
  branch?: string;
  /** `/azure-pipelines.yml`. */
  yamlPath?: string;
  /** Set when the key's folder and `folder` disagree. */
  conflict?: string;
}

/** A definition as the cycle compares it. `id` and `revision` ride along for the write and are never compared. */
export interface LivePipeline {
  id: number;
  name: string;
  folder: string;
  classic: boolean;
  repository?: string;
  branch?: string;
  yamlPath?: string;
}

export interface ApiDefinition {
  id: number;
  name: string;
  path?: string;
  revision?: number;
  quality?: string;
  process?: { type?: number; yamlFilename?: string };
  repository?: { id?: string; name?: string; type?: string; defaultBranch?: string };
  [key: string]: unknown;
}

const FIELDS = ["folder", "repository", "branch", "yamlPath"];
const lower = (s: string): string => s.toLowerCase();
const eqi = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && lower(a) === lower(b);

/** `azure-pipelines.yml` and `/azure-pipelines.yml` are the same file: the path is kept with one leading slash. */
export function yamlPathOf(path: string): string {
  return `/${path.replace(/^[\\/]+/, "")}`;
}

function desiredOf(key: string, p: PipelineConfig): DesiredPipeline {
  const k = splitPipelineRef(key);
  const declaredFolder = p.folder === undefined ? undefined : normalFolder(p.folder);
  const d: DesiredPipeline = {
    name: k.name,
    previously: p.previously,
    folder: k.folder ?? declaredFolder,
    repository: p.repository,
    branch: p.branch === undefined ? undefined : branchRef(p.branch),
    yamlPath: p.yamlPath === undefined ? undefined : yamlPathOf(p.yamlPath),
  };
  if (k.folder !== undefined && declaredFolder !== undefined && !eqi(k.folder, declaredFolder)) {
    d.conflict = `its key puts it in folder ${k.folder} and its folder field says ${declaredFolder}`;
  }
  return d;
}

function liveOf(d: ApiDefinition): LivePipeline {
  const yaml = d.process?.type === YAML_PROCESS;
  const repo = d.repository;
  return {
    id: d.id,
    name: d.name,
    folder: normalFolder(d.path),
    classic: !yaml,
    repository: repo?.name,
    branch: repo?.defaultBranch === undefined || repo.defaultBranch === "" ? undefined : branchRef(repo.defaultBranch),
    yamlPath: yaml && typeof d.process?.yamlFilename === "string" && d.process.yamlFilename !== "" ? yamlPathOf(d.process.yamlFilename) : undefined,
  };
}

/** Every definition of the project, in full. Drafts are left out: they are edits of another definition, not pipelines of their own. */
export async function readDefinitions(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<ApiDefinition[]> {
  const all = await client.list<ApiDefinition>("buildDefinitions", projectPath(project, DEFINITIONS), budget, { query: { includeAllProperties: true } });
  return all.filter((d) => d.quality !== "draft");
}

/** The fields of `d` that differ from `l`. Folder and repository compare without regard to case, as the service matches them. */
function compare(d: DesiredPipeline, l: LivePipeline) {
  const live = {
    folder: eqi(d.folder, l.folder) ? d.folder : l.folder,
    repository: eqi(d.repository, l.repository) ? d.repository : l.repository,
    branch: l.branch,
    yamlPath: l.yamlPath,
  };
  return declaredFieldChanges(d, live, FIELDS);
}

/** The definitions `ref` (a name, or `\folder\name`) names, narrowed by `folder` when it gives one. */
function matching(defs: readonly LivePipeline[], ref: string, folder?: string): LivePipeline[] {
  const r = splitPipelineRef(ref);
  let hits = defs.filter((x) => eqi(x.name, r.name) && (r.folder === undefined || eqi(x.folder, r.folder)));
  if (hits.length > 1 && folder !== undefined) hits = hits.filter((x) => eqi(x.folder, folder));
  return hits;
}

const classicError = (key: string, l: LivePipeline): string =>
  `pipeline ${key}: ${fullPipelineRef(l.folder, l.name)} is a classic pipeline; the warden writes only YAML pipelines and leaves it as it is`;

export const pipelinesCycle = defineCycle({
  name: "pipelines",
  verb: "org-unit",
  scopeKind: "project",
  ownedTypes: ["pipeline"],

  buildDesired(scope) {
    const pipelines = scope.config.pipelines;
    if (pipelines === undefined) return undefined;
    return Object.fromEntries(Object.entries(pipelines).map(([key, p]) => [key, desiredOf(key, p)]));
  },

  async fetchLive({ client, scope, budget }): Promise<LivePipeline[]> {
    let defs: ApiDefinition[];
    try {
      defs = await readDefinitions(client, scope.project, budget);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // As in the repos cycle: before a rename the project is under its former name, before a create it is not there yet.
      if (scope.previously !== undefined) {
        try {
          defs = await readDefinitions(client, scope.previously, budget);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          defs = [];
        }
      } else if (scope.config.create === true) {
        defs = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", DEFINITIONS);
      }
    }
    return defs.map(liveOf);
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const claimed = new Set<number>();
    const wanted: Record<string, DesiredPipeline> = {};
    const liveFor = new Map<string, LivePipeline>();

    // Each declared key to the one definition it names, if any.
    const unmatched: string[] = [];
    for (const [key, d] of Object.entries(desired)) {
      const hits = matching(live, key, d.folder);
      if (d.conflict !== undefined) {
        errors.push(`pipeline ${key}: ${d.conflict}`);
        for (const h of hits) claimed.add(h.id);
        continue;
      }
      if (hits.length > 1) {
        errors.push(`pipeline ${key} names ${hits.length} pipelines; give it with its folder, as ${fullPipelineRef(hits[0].folder, hits[0].name)}, or set folder`);
        for (const h of hits) claimed.add(h.id);
        continue;
      }
      if (hits.length === 1) {
        claimed.add(hits[0].id);
        if (hits[0].classic) errors.push(classicError(key, hits[0]));
        else {
          wanted[key] = d;
          liveFor.set(key, hits[0]);
        }
        continue;
      }
      unmatched.push(key);
    }

    // A key with no definition: a rename when `previously` names one nobody else claimed, otherwise a create.
    for (const key of unmatched) {
      const d = desired[key];
      if (d.previously !== undefined) {
        const old = matching(live, d.previously).filter((x) => !claimed.has(x.id));
        if (old.length === 1) {
          claimed.add(old[0].id);
          if (old[0].classic) {
            errors.push(classicError(key, old[0]));
            continue;
          }
          wanted[key] = d;
          liveFor.set(d.previously, old[0]);
          continue;
        }
      }
      const missing = (["repository", "yamlPath"] as const).filter((f) => d[f] === undefined);
      if (missing.length > 0) {
        errors.push(`pipeline ${key} does not exist, and creating it needs ${missing.join(" and ")}`);
        continue;
      }
      wanted[key] = d;
    }

    // What the policy does not name: a YAML pipeline is a delete candidate, keyed as a policy would name it; a classic one is never touched.
    const nameCount = new Map<string, number>();
    for (const l of live) nameCount.set(lower(l.name), (nameCount.get(lower(l.name)) ?? 0) + 1);
    const classicLeft: string[] = [];
    for (const l of live) {
      if (claimed.has(l.id)) continue;
      const ref = nameCount.get(lower(l.name)) === 1 ? l.name : fullPipelineRef(l.folder, l.name);
      if (l.classic) classicLeft.push(ref);
      else liveFor.set(ref, l);
    }
    if (classicLeft.length > 0 && ctx.isOwned("pipeline")) {
      warnings.push(`classic pipeline${classicLeft.length > 1 ? "s" : ""} ${classicLeft.sort().join(", ")} ${classicLeft.length > 1 ? "are" : "is"} not a YAML pipeline and not removed`);
    }

    diffNamed({
      resourceType: "pipeline",
      desired: wanted,
      live: liveFor,
      compareFields: compare,
      ctx,
      out: entries,
    });
    // A rename's `name` field shows the pipeline names, not the keys the diff matched on.
    for (const e of entries) {
      const f = e.fields?.[0];
      if (e.kind === "update" && f?.field === "name") {
        f.before = (e.before as LivePipeline).name;
        f.after = (e.after as DesiredPipeline).name;
      }
    }
    return { entries, managedCounts: { pipeline: live.filter((l) => !l.classic).length }, warnings, errors };
  },

  async apply({ client, scope, budget }, entry) {
    const base = projectPath(scope.project, DEFINITIONS);
    try {
      if (entry.kind === "create") {
        const d = entry.after as DesiredPipeline;
        const repoId = await client.repositoryId(scope.project, d.repository!, budget);
        // The definition is created whether or not the YAML file is on the branch yet: the 7.1
        // reference does not say the service checks it. If the service refuses, the apply fails
        // naming the pipeline and the next run tries again. Not confirmed against the service.
        // No queue is sent: the reference marks no body field as required, and a YAML pipeline
        // names its pool in the file. Not confirmed against the service either.
        await client.send(
          "POST",
          "buildDefinitions",
          base,
          {
            name: d.name,
            path: d.folder ?? "\\",
            type: "build",
            quality: "definition",
            process: { type: YAML_PROCESS, yamlFilename: d.yamlPath },
            repository: { id: repoId, name: d.repository, type: AZURE_REPOS_GIT, ...(d.branch === undefined ? {} : { defaultBranch: d.branch }) },
          },
          budget,
        );
        return;
      }
      const id = (entry.before as LivePipeline).id;
      if (entry.kind === "delete") {
        await client.send("DELETE", "buildDefinitions", `${base}/${id}`, undefined, budget);
        return;
      }
      // The reference's update takes the whole definition with the revision it was read at:
      // read it, change the declared fields, send it back. A rename is this one PUT.
      const d = entry.after as DesiredPipeline;
      const def = await client.get<ApiDefinition>("buildDefinitions", `${base}/${id}`, budget);
      const changed = new Set((entry.fields ?? []).map((f) => f.field));
      if (changed.has("name")) def.name = d.name;
      if (changed.has("folder")) def.path = d.folder;
      if (changed.has("yamlPath")) def.process = { ...(def.process ?? {}), type: YAML_PROCESS, yamlFilename: d.yamlPath };
      if (changed.has("repository") || changed.has("branch")) {
        const repo = { ...(def.repository ?? {}) };
        if (changed.has("repository")) {
          const repoId = await client.repositoryId(scope.project, d.repository!, budget);
          Object.assign(repo, { id: repoId, name: d.repository, type: AZURE_REPOS_GIT });
          delete (repo as Record<string, unknown>).url;
        }
        if (changed.has("branch")) repo.defaultBranch = d.branch;
        def.repository = repo;
      }
      await client.send("PUT", "buildDefinitions", `${base}/${id}`, def, budget);
    } finally {
      forgetDefinitions(client, scope.project);
    }
  },

  fieldPath: (scope, entry, field) =>
    field === "name" ? policyFieldPath(scope, "pipelines", entry.key, "previously") : policyFieldPath(scope, "pipelines", entry.key, field),

  /**
   * Every YAML pipeline of the project, keyed by name, or by `\folder\name`
   * when two pipelines share a name. A classic pipeline is named in a note and
   * left out, and so is the repository of a pipeline that reads anything but
   * an Azure Repos Git repository.
   */
  async dump({ client, scope, budget }) {
    const live = (await readDefinitions(client, scope.project, budget)).map((d) => ({ api: d, l: liveOf(d) }));
    const nameCount = new Map<string, number>();
    for (const { l } of live) nameCount.set(lower(l.name), (nameCount.get(lower(l.name)) ?? 0) + 1);
    const out: Record<string, PipelineConfig> = {};
    const classic: string[] = [];
    const notes: string[] = [];
    for (const { api, l } of live) {
      const unique = nameCount.get(lower(l.name)) === 1;
      const key = unique ? l.name : fullPipelineRef(l.folder, l.name);
      if (l.classic) {
        classic.push(key);
        continue;
      }
      const p: PipelineConfig = {};
      if (unique && l.folder !== "\\") p.folder = l.folder;
      if (api.repository?.type === AZURE_REPOS_GIT && l.repository !== undefined) p.repository = l.repository;
      else if (api.repository !== undefined) notes.push(`pipeline ${key} reads a ${api.repository.type ?? "non-Git"} repository, which the policy cannot name, so its repository and branch are not written`);
      if (p.repository !== undefined && l.branch !== undefined) p.branch = l.branch.startsWith("refs/heads/") ? l.branch.slice("refs/heads/".length) : l.branch;
      if (l.yamlPath !== undefined) p.yamlPath = l.yamlPath;
      out[key] = p;
    }
    if (classic.length > 0) notes.push(`classic pipeline${classic.length > 1 ? "s" : ""} ${classic.sort().join(", ")}: the warden writes only YAML pipelines`);
    return { config: Object.keys(out).length === 0 ? {} : { pipelines: out }, notes };
  },
});
