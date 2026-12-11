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

/**
 * A project's pipeline settings: the booleans of `{project}/_apis/build/generalsettings`,
 * under the API's own names. A field left out is not managed.
 */
export interface PipelineSettingsConfig {
  /** Write an audit log entry when a run is queued with variables that are not settable at queue time. */
  auditEnforceSettableVar?: boolean;
  /** Let forked repositories build pull requests. */
  buildsEnabledForForks?: boolean;
  /** Disable the creation of classic build pipelines. */
  disableClassicBuildPipelineCreation?: boolean;
  /** Disable the creation of classic pipelines. */
  disableClassicPipelineCreation?: boolean;
  /** Disable the creation of classic release pipelines. */
  disableClassicReleasePipelineCreation?: boolean;
  /** Sanitize the arguments of shell tasks. */
  enableShellTasksArgsSanitizing?: boolean;
  /** Turn on the preview (audit) mode of shell task argument sanitizing. */
  enableShellTasksArgsSanitizingAudit?: boolean;
  /** Reduce the access scope of all non-release pipelines to the current project. */
  enforceJobAuthScope?: boolean;
  /** Enforce the job authorization scope for builds of forked repositories. */
  enforceJobAuthScopeForForks?: boolean;
  /** Reduce the access scope of all release pipelines to the current project. */
  enforceJobAuthScopeForReleases?: boolean;
  /** Withhold secrets from builds of forked repositories. */
  enforceNoAccessToSecretsFromForks?: boolean;
  /** Limit the access of all pipelines to the repositories the pipeline names. */
  enforceReferencedRepoScopedToken?: boolean;
  /** Allow only variables marked settable at queue time to be set when a run is queued. */
  enforceSettableVar?: boolean;
  /** Turn on the protections for building pull requests from forks, project-wide. */
  forkProtectionEnabled?: boolean;
  /** Require a comment before a build runs on any pull request. */
  isCommentRequiredForPullRequest?: boolean;
  /** Let pipelines record metadata. */
  publishPipelineMetadata?: boolean;
  /** Require a comment before a build runs on a pull request from a non-team member who is not a contributor. */
  requireCommentsForNonTeamMemberAndNonContributors?: boolean;
  /** Require a comment before a build runs on a pull request from a non-team member. */
  requireCommentsForNonTeamMembersOnly?: boolean;
  /** Keep anonymous users out of the status badge API of all pipelines. */
  statusBadgesArePrivate?: boolean;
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
  /** Default branch, as `main` or `refs/heads/main`; it is sent as `refs/heads/main`. */
  defaultBranch?: string;
  /** True disables the repository (`isDisabled` in the API): it stays, and no one can read or push to it. */
  archived?: boolean;
  /** Branch policies scoped to this repository. */
  branchPolicies?: BranchPolicyConfig[];
}

/** Desired state for one project, keyed by its name in `OrgConfig.projects`. Only declared projects are managed. */
export interface ProjectConfig {
  /** The project's former name. A pending delete of that name and a create of this one collapse into a rename. */
  previously?: string;
  /** The project's description. */
  description?: string;
  /** True creates the project when it does not exist. Otherwise a missing declared project is an error. */
  create?: boolean;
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
