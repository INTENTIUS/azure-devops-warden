/**
 * Desired-state types for an Azure DevOps organization and its projects.
 *
 * Selective by omission: every field is optional. An absent field means "not
 * managed": the warden does not read, diff or change that part of the live
 * state. Names are the keys of the maps (an organization, a project, a
 * repository), so a policy reads the way the portal does.
 *
 * Adding a section's fields: each section below is a named interface with an
 * index signature, which is what keeps it open for now. A cycle's issue
 * replaces the index signature with its fields here, replaces the matching
 * entry in `schemas/governance.schema.json` `$defs` (same name, with
 * `properties` and `additionalProperties: false`), and the test in
 * `src/config/schema-sync.test.ts` checks the two agree.
 */

/**
 * The resource type names `owned` accepts, in the order the plan lists them.
 * A cycle that adds, renames or removes a type edits this list and the
 * `OwnedType` enum in the schema; the schema test fails until both match.
 */
export const OWNED_TYPES = [
  "project",
  "repo",
  "branch-policy",
  "repo-policy",
  "service-connection",
  "pipeline-permission",
  "environment",
  "environment-check",
  "variable-group",
  "agent-pool",
  "agent-queue",
] as const;

/** One of the resource types the warden may delete when the policy owns it. */
export type OwnedType = (typeof OWNED_TYPES)[number];

// ---------------------------------------------------------------------------
// Sections. Each is filled in by the issue named above it.
// ---------------------------------------------------------------------------

/** Organization-level agent pools, keyed by pool name. Fields: the agent-pools cycle. */
export interface AgentPoolConfig {
  [field: string]: unknown;
}

/** A project's pipeline settings. Fields: the pipeline-settings cycle. */
export interface PipelineSettingsConfig {
  [field: string]: unknown;
}

/** One branch policy, on a project or on a repository. Fields: the branch-policies cycle. */
export interface BranchPolicyConfig {
  [field: string]: unknown;
}

/** A service connection, keyed by name. Fields: the service-connections cycle. */
export interface ServiceConnectionConfig {
  [field: string]: unknown;
}

/** An environment, keyed by name. Fields: the environments cycle. */
export interface EnvironmentConfig {
  [field: string]: unknown;
}

/** A variable group, keyed by name. Fields: the variable-groups cycle. */
export interface VariableGroupConfig {
  [field: string]: unknown;
}

// ---------------------------------------------------------------------------
// Repositories, projects, organizations
// ---------------------------------------------------------------------------

/** Desired state for one repository, keyed by its name in `ProjectConfig.repos`. */
export interface RepoConfig {
  /** The repository's former name. A pending delete of that name and a create of this one collapse into a rename. */
  previously?: string;
  /** Default branch. Read by the projects and repos cycle. */
  defaultBranch?: string;
  /** Branch policies scoped to this repository. */
  branchPolicies?: BranchPolicyConfig[];
}

/** Desired state for one project, keyed by its name in `OrgConfig.projects`. Only declared projects are managed. */
export interface ProjectConfig {
  /** The project's former name. A pending delete of that name and a create of this one collapse into a rename. */
  previously?: string;
  pipelineSettings?: PipelineSettingsConfig;
  /** Project-wide branch policies: they apply to every repository. */
  branchPolicies?: BranchPolicyConfig[];
  repos?: Record<string, RepoConfig>;
  serviceConnections?: Record<string, ServiceConnectionConfig>;
  environments?: Record<string, EnvironmentConfig>;
  variableGroups?: Record<string, VariableGroupConfig>;
}

/** Desired state for one Azure DevOps organization, keyed by its name in `GovernanceConfig.orgs`. */
export interface OrgConfig {
  /**
   * Delete opt-in: the resource types the warden owns in this organization.
   * A live resource of a listed type that the policy does not name is planned
   * as a delete. Absent or empty, nothing is deleted.
   */
  owned?: OwnedType[];
  agentPools?: Record<string, AgentPoolConfig>;
  projects?: Record<string, ProjectConfig>;
}

/** The whole policy: the organizations to manage, keyed by name. */
export interface GovernanceConfig {
  orgs?: Record<string, OrgConfig>;
}
