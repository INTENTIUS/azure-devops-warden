/**
 * The `repos` cycle: the Git repositories the policy declares in a project.
 *
 *   GET   {project}/_apis/git/repositories         read (the reference documents no paging)
 *   POST  {project}/_apis/git/repositories         create, body { name, project: { id } }
 *   PATCH {project}/_apis/git/repositories/{id}    name, defaultBranch, isDisabled
 *
 * The policy writes a disabled repository as `archived: true`. `defaultBranch`
 * is given as `main` and sent as `refs/heads/main`. The cycle never deletes:
 * a live repository the policy does not name is in no change.
 *
 * The service sets a default branch only to a branch the repository has: on
 * a repository with no commits, a created one included, the PATCH is a 404
 * (TF401020) naming the ref, and the change fails until the branch is pushed.
 */

import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { projectPath } from "../auth/client.js";
import type { RepoConfig } from "../config/types.js";
import { declaredFieldChanges, defineCycle, diffNamed, isNotFound, policyFieldPath } from "./_shared.js";

/** A repository as the cycle compares it. `id` rides along for the write and is never compared. */
export interface LiveRepo {
  id: string;
  name: string;
  defaultBranch?: string;
  archived: boolean;
}

interface ApiRepo {
  id: string;
  name: string;
  defaultBranch?: string;
  isDisabled?: boolean;
}

type Desired = Pick<RepoConfig, "previously" | "defaultBranch" | "archived">;

/** `main` is `refs/heads/main`; a full ref is kept. */
export function branchRef(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

export const reposCycle = defineCycle({
  name: "repos",
  verb: "org-unit",
  scopeKind: "project",
  ownedTypes: [],
  buildDesired(scope) {
    const repos = scope.config.repos;
    if (repos === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(repos).map(([name, r]) => [
        name,
        { previously: r.previously, defaultBranch: r.defaultBranch === undefined ? undefined : branchRef(r.defaultBranch), archived: r.archived } as Desired,
      ]),
    );
  },

  async fetchLive({ client, scope, budget }): Promise<Map<string, LiveRepo>> {
    const read = (project: string) => client.list<ApiRepo>("repositories", projectPath(project, "_apis/git/repositories"), budget);
    let repos: ApiRepo[];
    try {
      repos = await read(scope.project);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // The project is not there under its declared name. In a dry run before a
      // rename, it is still under its former name; before a create, it is not
      // there yet, and the projects cycle makes it first in an apply.
      if (scope.previously !== undefined) {
        try {
          repos = await read(scope.previously);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          repos = [];
        }
      } else if (scope.config.create === true) {
        repos = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", "_apis/git/repositories");
      }
    }
    return new Map(repos.map((r) => [r.name, { id: r.id, name: r.name, defaultBranch: r.defaultBranch, archived: r.isDisabled === true }]));
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const declared = new Set<string>();
    for (const [name, d] of Object.entries(desired)) {
      declared.add(name.toLowerCase());
      if (d.previously !== undefined) declared.add(d.previously.toLowerCase());
    }
    // Only declared repositories are read into the diff, so none can be planned as a delete.
    const liveDeclared = new Map([...live].filter(([n]) => declared.has(n.toLowerCase())));
    diffNamed({
      resourceType: "repo",
      desired,
      live: liveDeclared,
      compareFields: (d, l) => declaredFieldChanges(d, l, ["defaultBranch", "archived"]),
      ctx,
      out: entries,
    });
    return { entries, managedCounts: {} };
  },

  async apply({ client, scope, budget }, entry) {
    const base = projectPath(scope.project, "_apis/git/repositories");
    if (entry.kind === "create") {
      const after = entry.after as Desired;
      const projectId = await client.projectId(scope.project, budget);
      const created = await client.send<ApiRepo>("POST", "repositories", base, { name: entry.key, project: { id: projectId } }, budget);
      const path = `${base}/${encodeURIComponent(created.id)}`;
      // Two writes: a new repository has no branch, so the service refuses the
      // default branch, and that refusal must not take `archived` with it.
      if (after.archived === true) await client.send("PATCH", "repositories", path, { isDisabled: true }, budget);
      if (after.defaultBranch !== undefined) await client.send("PATCH", "repositories", path, { defaultBranch: after.defaultBranch }, budget);
      return;
    }
    if (entry.kind === "update") {
      const id = (entry.before as LiveRepo).id;
      const body: Record<string, unknown> = {};
      for (const f of entry.fields ?? []) body[f.field === "archived" ? "isDisabled" : f.field] = f.after;
      await client.send("PATCH", "repositories", `${base}/${encodeURIComponent(id)}`, body, budget);
    }
  },

  fieldPath: (scope, entry, field) =>
    field === "name" ? policyFieldPath(scope, "repos", entry.key, "previously") : policyFieldPath(scope, "repos", entry.key, field),

  /** Every repository of the project: its default branch (`refs/heads/` dropped) and `archived` when it is disabled. */
  async dump({ client, scope, budget }) {
    const repos = await client.list<ApiRepo>("repositories", projectPath(scope.project, "_apis/git/repositories"), budget);
    const out: Record<string, RepoConfig> = {};
    for (const r of repos) {
      const repo: RepoConfig = {};
      if (typeof r.defaultBranch === "string" && r.defaultBranch !== "") {
        repo.defaultBranch = r.defaultBranch.startsWith("refs/heads/") ? r.defaultBranch.slice("refs/heads/".length) : r.defaultBranch;
      }
      if (r.isDisabled === true) repo.archived = true;
      out[r.name] = repo;
    }
    return { config: Object.keys(out).length === 0 ? {} : { repos: out } };
  },
});
