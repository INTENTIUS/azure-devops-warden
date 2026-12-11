/**
 * Variable group reads that more than one cycle needs: the list of a
 * project's groups and the lookup of a group's id from its name. The
 * `variable-groups` cycle writes with them, and pipeline permissions resolve
 * the groups they name through `variableGroupId`.
 *
 *   GET {project}/_apis/distributedtask/variablegroups        list (also the groups shared into the project)
 *   GET {project}/_apis/distributedtask/variablegroups/{id}   one group
 *
 * Writes are not project-scoped: they go to `_apis/distributedtask/variablegroups`.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";

export interface ApiVariableValue {
  /** Null for a secret variable: the API never returns it. */
  value?: string | null;
  isSecret?: boolean;
  isReadOnly?: boolean;
}

export interface ApiVariableGroupRef {
  name?: string;
  /** Where the service keeps the group's description for this project. */
  description?: string | null;
  projectReference?: { id?: string; name?: string };
}

/** A variable group as the API returns it. Only the fields the warden reads or sends back are typed. */
export interface ApiVariableGroup {
  id: number;
  name: string;
  description?: string;
  /** `Vsts` for a group the service holds; anything else (a Key Vault link) is not reconciled. */
  type?: string;
  providerData?: unknown;
  variables?: Record<string, ApiVariableValue>;
  /** Null in the list; a read by id carries them. */
  variableGroupProjectReferences?: ApiVariableGroupRef[] | null;
}

/** The project-scoped route: list and get. */
export const variableGroupsReadPath = (project: string): string => projectPath(project, "_apis/distributedtask/variablegroups");

/** The route add, update and delete use: not project-scoped. */
export const VARIABLE_GROUPS_WRITE_PATH = "_apis/distributedtask/variablegroups";

export function listVariableGroups(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<ApiVariableGroup[]> {
  return client.list<ApiVariableGroup>("variableGroups", variableGroupsReadPath(project), budget);
}

export function getVariableGroup(client: AzureDevOpsClient, project: string, id: number, budget: RateBudget): Promise<ApiVariableGroup> {
  return client.get<ApiVariableGroup>("variableGroups", `${variableGroupsReadPath(project)}/${id}`, budget);
}

/**
 * A variable group's id from its name in a project, matched without regard to
 * case. Throws a 404 error naming the group when the project has none.
 */
export async function variableGroupId(client: AzureDevOpsClient, project: string, name: string, budget: RateBudget): Promise<number> {
  const hit = (await listVariableGroups(client, project, budget)).find((g) => g.name.toLowerCase() === name.toLowerCase());
  if (!hit) throw new AzureDevOpsApiError(`variable group '${name}' was not found in project '${project}'`, 404, "GET", "_apis/distributedtask/variablegroups");
  return hit.id;
}
