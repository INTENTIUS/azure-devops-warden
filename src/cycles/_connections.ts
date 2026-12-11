/**
 * Service connections as the API returns them, and the lookups other cycles
 * share: the `service-connections` cycle uses them to read and write, and a
 * cycle that attaches something to a connection (pipeline permissions) uses
 * `serviceConnectionId` to turn the policy's name into the id the API wants.
 *
 *   GET {project}/_apis/serviceendpoint/endpoints    the connections of a project
 *
 * The reference documents the list as project-scoped and documents no paging.
 * A connection shared into several projects shows in the list of each, with
 * the same id.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";

/** One entry of `serviceEndpointProjectReferences`. */
export interface ApiProjectReference {
  name?: string;
  description?: string;
  projectReference: { id: string; name?: string };
}

/** A service endpoint, the fields of the 7.1 `ServiceEndpoint` the warden reads. */
export interface ApiServiceEndpoint {
  id: string;
  name: string;
  type?: string;
  url?: string | null;
  description?: string | null;
  authorization?: { scheme?: string; parameters?: Record<string, string | null> | null } | null;
  data?: Record<string, string | null> | null;
  isReady?: boolean;
  isShared?: boolean;
  owner?: string;
  operationStatus?: unknown;
  serviceEndpointProjectReferences?: ApiProjectReference[];
}

/** Every service connection the project holds, failed ones included (`includeFailed`), so a connection that is not ready is not mistaken for a missing one. */
export function listServiceEndpoints(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<ApiServiceEndpoint[]> {
  return client.list<ApiServiceEndpoint>("serviceEndpoints", projectPath(project, "_apis/serviceendpoint/endpoints"), budget, { query: { includeFailed: true } });
}

/** The ids of the project's connections, keyed by lower-cased name. */
export async function serviceConnectionIds(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<Map<string, string>> {
  const all = await listServiceEndpoints(client, project, budget);
  return new Map(all.map((e) => [e.name.toLowerCase(), e.id]));
}

/** A connection's id from its project and name (case-insensitive). One list request per call; a missing connection is a 404. */
export async function serviceConnectionId(client: AzureDevOpsClient, project: string, name: string, budget: RateBudget): Promise<string> {
  const id = (await serviceConnectionIds(client, project, budget)).get(name.toLowerCase());
  if (id === undefined) {
    throw new AzureDevOpsApiError(`service connection '${name}' was not found in project '${project}'`, 404, "GET", "_apis/serviceendpoint/endpoints");
  }
  return id;
}
