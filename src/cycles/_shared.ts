/**
 * Helpers the cycles share. A cycle file imports its contract from
 * `../reconcile/cycle.js` and its building blocks from here.
 */

import { diffCollection, diffFields, type ChangeSetEntry, type FieldChange } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { projectPath } from "../auth/client.js";
import type { ProjectScope, Scope } from "../config/scopes.js";
import { seg } from "../reconcile/origin.js";
import type { DiffContext } from "../reconcile/cycle.js";

export { diffCollection, diffFields, deepEqual } from "@intentius/chant/reconcile";
export type { ChangeSetEntry, FieldChange, RateBudget } from "@intentius/chant/reconcile";
export { defineCycle } from "../reconcile/cycle.js";
export type { AzureDevOpsCycle, CycleContext, CycleDiff, DiffContext } from "../reconcile/cycle.js";

/** True for a 404 from the client: the object is not there. */
export function isNotFound(err: unknown): boolean {
  return err instanceof AzureDevOpsApiError && err.status === 404;
}

/** A path under the scope's project, with the project name escaped: `projectApi(scope, "_apis/build/generalsettings")`. */
export function projectApi(scope: ProjectScope, rest: string): string {
  return projectPath(scope.project, rest);
}

/**
 * The policy path of a field below the scope, for `fieldPath`:
 * `policyFieldPath(scope, "repos", "api", "defaultBranch")` is
 * `orgs.acme.projects.Platform.repos.api.defaultBranch`.
 */
export function policyFieldPath(scope: Scope, ...keys: Array<string | number>): string {
  return `${scope.path}${keys.map(seg).join("")}`;
}

/**
 * The fields of `desired` that differ from `live`, comparing only the fields
 * `desired` has. A field left out of the policy is never compared, whatever
 * its live value. `previously` is a former name, not a field, and is never
 * compared either. `keys` narrows the comparison further.
 */
export function declaredFieldChanges(desired: object, live: object, keys?: string[]): FieldChange[] {
  const present = Object.fromEntries(Object.entries(desired).filter(([k, v]) => v !== undefined && k !== "previously"));
  return diffFields(present, live as Record<string, unknown>, keys);
}

/** A singleton section, such as a project's pipeline settings: one update entry when a declared field differs, nothing otherwise. */
export function diffSingleton(resourceType: string, key: string, desired: object, live: object, out: ChangeSetEntry[]): void {
  const fields = declaredFieldChanges(desired, live);
  if (fields.length > 0) out.push({ kind: "update", resourceType, key, before: live, after: desired, fields });
}

export interface DiffNamedParams<D, L> {
  /** The `owned` name of the type, stamped on every entry. */
  resourceType: string;
  /** Desired objects keyed by name, as the policy writes them. */
  desired: Readonly<Record<string, D>>;
  /** Live objects keyed by name. */
  live: ReadonlyMap<string, L>;
  /** The fields of one desired object that differ from its live object. Usually `declaredFieldChanges`. */
  compareFields: (desired: D, live: L) => FieldChange[];
  ctx: DiffContext;
  out: ChangeSetEntry[];
  /** Prepended to each entry key, for objects under a parent: `api/`. */
  keyPrefix?: string;
  /** The former name of a desired object, for a rename. Default: its `previously` field. */
  previouslyOf?: (desired: D) => string | undefined;
}

/**
 * The diff of a named collection, on chant's `diffCollection`, with two
 * things Azure DevOps needs:
 *
 * - Names match without regard to case, as the service compares them. A live
 *   object is keyed under the policy's spelling when the two differ only in
 *   case.
 * - A desired object with no live match whose `previously` names a live
 *   object that the policy does not declare is a rename: one update whose
 *   first field is `name`, never a delete and a create.
 *
 * Deletes follow `ctx.isOwned(resourceType)`. Returns the live count, for
 * `CycleDiff.managedCounts`.
 */
export function diffNamed<D, L>(p: DiffNamedParams<D, L>): number {
  const previouslyOf = p.previouslyOf ?? ((d: D) => (d as { previously?: unknown }).previously as string | undefined);
  const liveByLower = new Map<string, [string, L]>();
  for (const [name, l] of p.live) liveByLower.set(name.toLowerCase(), [name, l]);
  const declaredLower = new Set(Object.keys(p.desired).map((n) => n.toLowerCase()));

  const desired = new Map<string, D>();
  const live = new Map<string, L>();
  const claimed = new Set<string>();
  for (const [name, d] of Object.entries(p.desired)) {
    desired.set(name, d);
    const hit = liveByLower.get(name.toLowerCase());
    if (hit) {
      live.set(name, hit[1]);
      claimed.add(name.toLowerCase());
      continue;
    }
    const prev = previouslyOf(d);
    const old = prev === undefined ? undefined : liveByLower.get(prev.toLowerCase());
    if (prev !== undefined && old && !declaredLower.has(prev.toLowerCase()) && !claimed.has(prev.toLowerCase())) {
      claimed.add(prev.toLowerCase());
      desired.delete(name);
      p.out.push({
        kind: "update",
        resourceType: p.resourceType,
        key: `${p.keyPrefix ?? ""}${name}`,
        before: old[1],
        after: d,
        fields: [{ field: "name", before: old[0], after: name }, ...p.compareFields(d, old[1])],
      });
    }
  }
  for (const [lower, [name, l]] of liveByLower) if (!claimed.has(lower)) live.set(name, l);

  diffCollection({
    resourceType: p.resourceType,
    keyPrefix: p.keyPrefix,
    desired,
    live,
    compareFields: p.compareFields,
    opts: { isOwned: (type) => p.ctx.isOwned(type) },
    out: p.out,
  });
  return p.live.size;
}
