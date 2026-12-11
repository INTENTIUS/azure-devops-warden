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
