/**
 * The `projects` cycle: the projects the policy declares, in the organization.
 *
 *   GET   _apis/projects          read, paged by $top and $skip
 *   POST  _apis/projects          create (202, an operation)
 *   PATCH _apis/projects/{id}     update name and description (an operation)
 *
 * Only declared projects are managed, and the cycle never deletes: a live
 * project the policy does not name is not in any change, whatever `owned`
 * holds. A declared project that is missing is an error naming it, unless it
 * sets `create: true`. Visibility is read and reported (a public project is a
 * warning) and never written.
 */

import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import type { ProjectConfig } from "../config/types.js";
import { declaredFieldChanges, defineCycle, diffNamed, policyFieldPath } from "./_shared.js";
import { waitForOperation, type OperationRef } from "./_operations.js";

export interface LiveProject {
  id: string;
  name: string;
  description?: string;
  visibility?: string;
  state?: string;
}

/** The fields of a project the cycle compares: what the policy may declare. */
type Desired = Pick<ProjectConfig, "description" | "previously" | "create">;

const projectsOf = (config: Record<string, ProjectConfig>): Record<string, Desired> =>
  Object.fromEntries(Object.entries(config).map(([name, p]) => [name, { description: p.description, previously: p.previously, create: p.create }]));

/** Live projects keyed by name, with the ids kept on the objects and never compared. */
export interface LiveProjects {
  byName: Map<string, LiveProject>;
}

export const projectsCycle = defineCycle({
  name: "projects",
  verb: "org-unit",
  scopeKind: "org",
  ownedTypes: [],
  buildDesired: (scope) => (scope.config.projects === undefined ? undefined : projectsOf(scope.config.projects)),

  async fetchLive({ client, budget }, desired): Promise<LiveProjects> {
    const all = await client.list<LiveProject>("projects", "_apis/projects", budget);
    const byName = new Map(all.map((p) => [p.name, p]));
    const lower = new Set([...byName.keys()].map((n) => n.toLowerCase()));
    const missing = Object.entries(desired)
      .filter(([name, d]) => !lower.has(name.toLowerCase()) && !(d.previously !== undefined && lower.has(d.previously.toLowerCase())) && d.create !== true)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(
        `declared project${missing.length > 1 ? "s" : ""} not found in organization '${client.organization}': ${missing.join(", ")}. Set create: true on a project to have it created.`,
      );
    }
    return { byName };
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    // Only declared projects are read into the diff, so no live project can be planned as a delete.
    const declared = new Set<string>();
    for (const [name, d] of Object.entries(desired)) {
      declared.add(name.toLowerCase());
      if (d.previously !== undefined) declared.add(d.previously.toLowerCase());
    }
    const liveDeclared = new Map([...live.byName].filter(([n]) => declared.has(n.toLowerCase())));
    const wanted = Object.fromEntries(Object.entries(desired).map(([n, d]) => [n, { description: d.description, previously: d.previously }]));
    diffNamed({
      resourceType: "project",
      desired: wanted,
      live: liveDeclared,
      compareFields: (d, l) => declaredFieldChanges(d, l, ["description"]),
      ctx,
      out: entries,
    });
    const warnings: string[] = [];
    for (const [name, p] of live.byName) {
      if (declared.has(name.toLowerCase()) && p.visibility === "public") {
        warnings.push(`project ${name} is public; visibility is reported and not changed by the warden`);
      }
    }
    return { entries, managedCounts: {}, warnings };
  },

  async apply({ client, budget }, entry) {
    if (entry.kind === "create") {
      const after = entry.after as { description?: string };
      const body: Record<string, unknown> = {
        name: entry.key,
        capabilities: { versioncontrol: { sourceControlType: "Git" }, processTemplate: { templateTypeId: PROCESS_TEMPLATE } },
      };
      if (after.description !== undefined) body.description = after.description;
      const ref = await client.send<OperationRef>("POST", "projects", "_apis/projects", body, budget);
      await waitForOperation(client, ref, `create project ${entry.key}`, budget);
      return;
    }
    if (entry.kind === "update") {
      const id = (entry.before as LiveProject).id;
      const body = Object.fromEntries((entry.fields ?? []).map((f) => [f.field, f.after]));
      const ref = await client.send<OperationRef>("PATCH", "projects", `_apis/projects/${encodeURIComponent(id)}`, body, budget);
      await waitForOperation(client, ref, `update project ${entry.key}`, budget);
    }
  },

  fieldPath: (scope, entry, field) =>
    field === "name" ? policyFieldPath(scope, "projects", entry.key, "previously") : policyFieldPath(scope, "projects", entry.key, field),

  /** The description of each project being dumped. Visibility is not a policy field: a public project is named in a note. */
  async dump({ client, budget, projects }) {
    const all = await client.list<LiveProject>("projects", "_apis/projects", budget);
    const byLower = new Map(all.map((p) => [p.name.toLowerCase(), p]));
    const out: Record<string, ProjectConfig> = {};
    const notes: string[] = [];
    for (const name of projects) {
      const p = byLower.get(name.toLowerCase());
      if (p === undefined) continue;
      out[name] = typeof p.description === "string" && p.description !== "" ? { description: p.description } : {};
      if (p.visibility === "public") notes.push(`project ${name} is public; visibility is reported and not written, and reconcile warns about it`);
    }
    return { config: { projects: out }, notes };
  },
});

/** The process template id from the reference's create sample. A project needs one at creation; it can be changed in the portal later. */
const PROCESS_TEMPLATE = "6b724908-ef14-45cf-84f8-768b5384da45";
