/**
 * The scopes a policy resolves to. The reconcile loop runs each cycle once per
 * scope id. Scope ids are kind-prefixed: `org:{org}` and `project:{org}/{project}`.
 * Only a project the policy declares becomes a scope; the warden never walks
 * the organization and claims a project the policy does not name.
 */
import type { GovernanceConfig, OrgConfig, ProjectConfig } from "./types.js";
import { policyPath } from "../reconcile/origin.js";

export interface OrgScope {
  kind: "org";
  id: string;
  org: string;
  config: OrgConfig;
  /** Path of this scope's config in the policy, for origin lookups. */
  path: string;
}

export interface ProjectScope {
  kind: "project";
  id: string;
  org: string;
  project: string;
  config: ProjectConfig;
  /** The project's former name, when the policy declares one. */
  previously?: string;
  path: string;
}

export type Scope = OrgScope | ProjectScope;

export const orgScopeId = (org: string): string => `org:${org}`;
export const projectScopeId = (org: string, project: string): string => `project:${org}/${project}`;

/** Split a scope id into its parts; undefined when it is not one of the two forms. */
export function parseScopeId(id: string): { kind: "org"; org: string } | { kind: "project"; org: string; project: string } | undefined {
  if (id.startsWith("org:") && id.length > 4 && !id.includes("/")) return { kind: "org", org: id.slice(4) };
  if (id.startsWith("project:")) {
    const rest = id.slice("project:".length);
    const slash = rest.indexOf("/");
    if (slash > 0 && slash < rest.length - 1) return { kind: "project", org: rest.slice(0, slash), project: rest.slice(slash + 1) };
  }
  return undefined;
}

/** Every scope the policy declares: each organization, then each of its declared projects, in policy order. An empty policy has none. */
export function resolveScopes(config: GovernanceConfig): Scope[] {
  const scopes: Scope[] = [];
  for (const [org, orgConfig] of Object.entries(config.orgs ?? {})) {
    scopes.push({ kind: "org", id: orgScopeId(org), org, config: orgConfig, path: policyPath("orgs", org) });
    for (const [project, projectConfig] of Object.entries(orgConfig.projects ?? {})) {
      scopes.push({
        kind: "project",
        id: projectScopeId(org, project),
        org,
        project,
        config: projectConfig,
        previously: projectConfig.previously,
        path: policyPath("orgs", org, "projects", project),
      });
    }
  }
  return scopes;
}
