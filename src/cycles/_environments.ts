/**
 * Environments by name and by id, for the cycles that read or write something
 * addressed through an environment: `environments` itself, and any cycle that
 * names an environment as a resource (pipeline permissions).
 *
 *   GET {project}/_apis/distributedtask/environments    every environment of a project
 *
 * The API addresses an environment by a number. `environmentId` turns the
 * name the policy uses into that number, reading the list once per client and
 * project, and again on a miss so an environment created earlier in the same
 * run is found. The id is carried to the write and never compared or printed.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";

/** An environment as the list returns it, reduced to what the warden reads. */
export interface ApiEnvironment {
  id: number;
  name: string;
  description?: string;
}

export const environmentsPath = (project: string): string => projectPath(project, "_apis/distributedtask/environments");

/** Every environment of `project`, following the area's paging. */
export function listEnvironments(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<ApiEnvironment[]> {
  return client.list<ApiEnvironment>("environments", environmentsPath(project), budget);
}

const cache = new WeakMap<AzureDevOpsClient, Map<string, Map<string, number>>>();

/** Remember the ids of a list that was just read, so a later `environmentId` does not read it again. */
export function noteEnvironments(client: AzureDevOpsClient, project: string, envs: readonly ApiEnvironment[]): void {
  let byProject = cache.get(client);
  if (!byProject) cache.set(client, (byProject = new Map()));
  byProject.set(project.toLowerCase(), new Map(envs.map((e) => [e.name.toLowerCase(), e.id])));
}

/** The id of the environment `name` in `project`, read once per client and again on a miss. Names match without regard to case. */
export async function environmentId(client: AzureDevOpsClient, project: string, name: string, budget: RateBudget): Promise<number> {
  const key = name.toLowerCase();
  const hit = cache.get(client)?.get(project.toLowerCase())?.get(key);
  if (hit !== undefined) return hit;
  noteEnvironments(client, project, await listEnvironments(client, project, budget));
  const id = cache.get(client)?.get(project.toLowerCase())?.get(key);
  if (id === undefined) {
    throw new AzureDevOpsApiError(`environment '${name}' was not found in project '${project}' of organization '${client.organization}'`, 404, "GET", "_apis/distributedtask/environments");
  }
  return id;
}
