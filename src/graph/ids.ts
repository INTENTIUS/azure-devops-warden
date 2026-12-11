/**
 * Graph node ids, shared by the graph reader and the `--plan-json` part so the
 * two name the same node for the same object.
 *
 *   org/{org}                                       organization
 *   project/{org}/{project}                         project
 *   repo/{org}/{project}/{repo}                     repository
 *   policy/{org}/{project}/{repo or *}/{key}        branch or repository policy (key: config/policy-key.ts)
 *   connection/{org}/{project}/{name}               service connection
 *   environment/{org}/{project}/{name}              environment
 */

import { parseScopeId } from "../config/scopes.js";
import type { ChangeSetEntry } from "@intentius/chant/reconcile";

export const orgNodeId = (org: string): string => `org/${org}`;
export const projectNodeId = (org: string, project: string): string => `project/${org}/${project}`;
export const repoNodeId = (org: string, project: string, repo: string): string => `repo/${org}/${project}/${repo}`;
export const policyNodeId = (org: string, project: string, repo: string | undefined, key: string): string =>
  `policy/${org}/${project}/${repo ?? "*"}/${key}`;
export const connectionNodeId = (org: string, project: string, name: string): string => `connection/${org}/${project}/${name}`;
export const environmentNodeId = (org: string, project: string, name: string): string => `environment/${org}/${project}/${name}`;

/**
 * Resource types that are a graph node of their own, by the id a change of
 * that type has. A change of any other type is addressed under the node of the
 * scope it was planned in (or of its parent, see {@link PARENT_TYPES}).
 */
type NodeOf = (org: string, project: string | undefined, key: string) => string | undefined;

const inProject =
  (make: (org: string, project: string, key: string) => string): NodeOf =>
  (org, project, key) =>
    project === undefined ? undefined : make(org, project, key);

const OWN_NODE: Readonly<Record<string, NodeOf>> = {
  // A project change planned in the organization scope: the key is the project name.
  project: (org, project, key) => (project === undefined ? projectNodeId(org, key) : undefined),
  repo: inProject(repoNodeId),
  // A branch or repository policy's key is `<repo or *>/<policy key>` (config/policy-key.ts), the tail of its node id.
  "branch-policy": inProject((org, project, key) => `policy/${org}/${project}/${key}`),
  "repo-policy": inProject((org, project, key) => `policy/${org}/${project}/${key}`),
  "service-connection": inProject(connectionNodeId),
  environment: inProject(environmentNodeId),
};

/** Resource types a change of which sits under a repository: the key is `<repo>/<rest>`. */
const REPO_CHILD_TYPES: ReadonlySet<string> = new Set(["repo-permission", "repo-setting"]);

/** Resource types a change of which sits under an environment: the key is `<environment>/<rest>`. */
const ENVIRONMENT_CHILD_TYPES: ReadonlySet<string> = new Set(["environment-check"]);

/** The node a change belongs to, and whether the change is the node itself. */
function placeOf(scopeId: string, entry: Pick<ChangeSetEntry, "resourceType" | "key">): { node: string; own: boolean } {
  const scope = parseScopeId(scopeId);
  if (scope === undefined) throw new Error(`not a scope id: ${scopeId}`);
  const project = scope.kind === "project" ? scope.project : undefined;
  const own = OWN_NODE[entry.resourceType]?.(scope.org, project, entry.key);
  if (own !== undefined) return { node: own, own: true };
  if (project !== undefined && REPO_CHILD_TYPES.has(entry.resourceType)) {
    const slash = entry.key.indexOf("/");
    if (slash > 0) return { node: repoNodeId(scope.org, project, entry.key.slice(0, slash)), own: false };
  }
  if (project !== undefined && ENVIRONMENT_CHILD_TYPES.has(entry.resourceType)) {
    const slash = entry.key.indexOf("/");
    if (slash > 0) return { node: environmentNodeId(scope.org, project, entry.key.slice(0, slash)), own: false };
  }
  return { node: project === undefined ? orgNodeId(scope.org) : projectNodeId(scope.org, project), own: false };
}

/** The graph node a change belongs to: the node itself for a node's own type, the node it sits under otherwise. */
export function nodeAddress(scopeId: string, entry: Pick<ChangeSetEntry, "resourceType" | "key">): string {
  return placeOf(scopeId, entry).node;
}

/**
 * A planned change's address in a `--plan-json` part: the node id when the
 * change is that node itself (a repository's `repo` change), otherwise
 * `<node id>#<resourceType>[<key>]` under the node it belongs to. chant places
 * the entry on the node before the first `#`.
 */
export function planAddress(scopeId: string, entry: Pick<ChangeSetEntry, "resourceType" | "key">): string {
  const { node, own } = placeOf(scopeId, entry);
  return own ? node : `${node}#${entry.resourceType}[${entry.key}]`;
}
