/**
 * `dump`: an organization's live state, for the projects asked for, written
 * as a policy. Feeding the result to `reconcile` against the same state plans
 * nothing, so an existing project can be adopted from it.
 *
 * Each cycle writes its own sections through its optional `dump` (see
 * `reconcile/cycle.ts`). This module never names a cycle: it runs the dump of
 * every selected cycle, an organization cycle once and a project cycle once
 * per project, through a client that refuses anything but a read, and merges
 * the parts into one policy. A selected cycle without a `dump` is named in a
 * note and its sections are left out.
 *
 * The policy never holds `owned`, so it deletes nothing until its author adds
 * that list.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";
import type { GovernanceConfig, OrgConfig, ProjectConfig } from "../config/types.js";
import { orgScopeId, projectScopeId, type OrgScope, type ProjectScope } from "../config/scopes.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import { policyPath } from "../reconcile/origin.js";
import { readOnlyClient } from "../reconcile/read-only.js";
import { listProjectNames, pickProjects } from "../repos-list.js";

export interface DumpOptions {
  client: AzureDevOpsClient;
  budget: RateBudget;
  /** The cycles to dump, in registry order. */
  cycles: readonly AnyCycle[];
  /** The projects to dump, matched without regard to case. An unknown one throws `UnknownProjectError`. */
  projects: readonly string[];
}

export interface DumpResult {
  config: GovernanceConfig;
  /** What was left out, and why, each line prefixed with where it was read. */
  notes: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Merge `from` into `into`. Objects merge key by key; anything else from
 * `from` replaces what is there. Two cycles write disjoint fields, so the
 * order does not matter; a pipeline-permissions dump can add `pipelines` to
 * an environment another cycle wrote.
 */
export function mergeInto(into: Obj, from: Obj): Obj {
  for (const [k, v] of Object.entries(from)) {
    if (v === undefined) continue;
    const have = into[k];
    if (isObj(have) && isObj(v)) mergeInto(have, v);
    else into[k] = isObj(v) ? mergeInto({}, v) : v;
  }
  return into;
}

export async function dumpPolicy(opts: DumpOptions): Promise<DumpResult> {
  const { client, budget } = opts;
  const org = client.organization;
  const projects = pickProjects(await listProjectNames(client, budget), [...opts.projects]);
  const notes: string[] = [];

  const orgConfig: OrgConfig = { projects: Object.fromEntries(projects.map((p) => [p, {} as ProjectConfig])) };
  const orgScope: OrgScope = { kind: "org", id: orgScopeId(org), org, config: {}, path: policyPath("orgs", org) };
  const projectScope = (project: string): ProjectScope => ({
    kind: "project",
    id: projectScopeId(org, project),
    org,
    project,
    config: {},
    path: policyPath("orgs", org, "projects", project),
  });

  for (const cycle of opts.cycles) {
    if (cycle.dump === undefined) {
      notes.push(`${cycle.name}: this cycle does not write a dump, so its sections are left out`);
      continue;
    }
    const reader = readOnlyClient(client, cycle.name, cycle.readsByPost);
    if (cycle.scopeKind === "org") {
      const part = await cycle.dump({ client: reader, scope: orgScope, budget, projects });
      mergeInto(orgConfig as Obj, part.config as Obj);
      for (const n of part.notes ?? []) notes.push(`${org} ${cycle.name}: ${n}`);
      continue;
    }
    for (const project of projects) {
      const part = await cycle.dump({ client: reader, scope: projectScope(project), budget, projects });
      mergeInto(orgConfig.projects![project] as Obj, part.config as Obj);
      for (const n of part.notes ?? []) notes.push(`${project} ${cycle.name}: ${n}`);
    }
  }

  // Never written, whatever a part holds: a dumped policy deletes nothing.
  delete (orgConfig as Obj).owned;
  return { config: { orgs: { [org]: orgConfig } }, notes };
}
