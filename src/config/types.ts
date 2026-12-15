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
  "variable",
  "agent-pool",
  "agent-queue",
  "pipeline",
] as const;

/** One of the resource types the warden may delete when the policy owns it. */
export type OwnedType = (typeof OWNED_TYPES)[number];

// ---------------------------------------------------------------------------
// Sections. Each is filled in by the issue named above it.
// ---------------------------------------------------------------------------

/** An organization-level agent pool, keyed by pool name in `OrgConfig.agentPools`. A hosted pool takes no field. */
export interface AgentPoolConfig {
  /** True creates the pool when it does not exist. Otherwise a missing declared pool is an error. */
  create?: boolean;
  /** Whether a queue is provisioned in every project (`autoProvision` in the API). */
  autoProvision?: boolean;
  /** Whether the agents of the pool may update themselves (`autoUpdate` in the API). */
  autoUpdate?: boolean;
}

/**
 * A project's queue on an agent pool, keyed by the pool's name in
 * `ProjectConfig.agentQueues`. The queue is named after the pool. It has no
 * field of its own: naming the pool is the declaration.
 */
export interface AgentQueueConfig {
  /**
   * Which pipelines may use this resource: `"all"` for open access, or the names of exactly the
   * pipelines that may (a name with its folder, such as `\team\deploy`, when two pipelines share
   * a name). Absent means not managed. Applied by the `pipeline-permissions` cycle.
   */
  pipelines?: "all" | string[];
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

/**
 * One branch policy configuration, on the whole project (`ProjectConfig.branchPolicies`)
 * or on one repository (`RepoConfig.branchPolicies`). `type` says which; each
 * type takes the common fields and its own, and a field of another type is
 * refused at load. An entry is matched to a live configuration by its key: the
 * type and the scope (`refName`, `matchKind`), plus `pipeline` for
 * `build-validation` and `statusGenre`/`statusName` for `status-check`; when
 * several share that, `pathFilters` and then `reviewers` tell them apart.
 * CYCLES.md gives the table.
 */
export interface BranchPolicyConfig {
  type?: "minimum-reviewers" | "build-validation" | "required-reviewers" | "comment-resolution" | "work-item-linking" | "merge-strategy" | "status-check";
  /** The branch, as `main` or `refs/heads/main`, taken with its case. For `prefix`, the start of the ref names it covers. Not given for `defaultBranch`. */
  refName?: string;
  /** `exact` (the default), `prefix`, or `defaultBranch` for the default branch of every repository (project level only). */
  matchKind?: "exact" | "prefix" | "defaultBranch";
  /** Whether the policy is on. A create sends true when the policy leaves it out. */
  isEnabled?: boolean;
  /** Whether the policy blocks completion of a pull request (required) or only reports (optional). A create sends true when the policy leaves it out. */
  isBlocking?: boolean;
  /** minimum-reviewers, required-reviewers: how many approvals are needed. */
  minimumApproverCount?: number;
  /** minimum-reviewers, required-reviewers: whether the author's own vote counts. */
  creatorVoteCounts?: boolean;
  /** minimum-reviewers: whether a reviewer may reject and still let the pull request complete. */
  allowDownvotes?: boolean;
  /** minimum-reviewers: reset all votes when the source branch changes. */
  resetOnSourcePush?: boolean;
  /** minimum-reviewers: reset rejections when the source branch changes. */
  resetRejectionsOnSourcePush?: boolean;
  /** minimum-reviewers: require a vote on the last iteration. */
  requireVoteOnLastIteration?: boolean;
  /** minimum-reviewers: require a vote on each iteration. */
  requireVoteOnEachIteration?: boolean;
  /** minimum-reviewers: the last pusher's vote does not count. */
  blockLastPusherVote?: boolean;
  /** build-validation: the pipeline's name, or its folder and name (`\folder\name`) when two pipelines share a name. Part of the key. */
  pipeline?: string;
  /** build-validation: the name the pull request shows for the check. */
  displayName?: string;
  /** build-validation: a passing build stays valid until the source branch changes. */
  queueOnSourceUpdateOnly?: boolean;
  /** build-validation: the build is queued by hand, not on each update. */
  manualQueueOnly?: boolean;
  /** build-validation: minutes a passing build stays valid; 0 means it never expires. */
  validDuration?: number;
  /** build-validation, required-reviewers, status-check: the path filters, in order (`filenamePatterns` in the API). A `!` entry excludes what came before. */
  pathFilters?: string[];
  /** required-reviewers: users or groups by name, as the portal shows them. */
  reviewers?: string[];
  /** required-reviewers: the text added to each pull request the policy touches. */
  message?: string;
  /** merge-strategy: allow a squash merge. */
  allowSquash?: boolean;
  /** merge-strategy: allow a merge commit (no fast-forward). */
  allowNoFastForward?: boolean;
  /** merge-strategy: allow a rebase and fast-forward. */
  allowRebase?: boolean;
  /** merge-strategy: allow a rebase with a merge commit. */
  allowRebaseMerge?: boolean;
  /** status-check: the status name. Part of the key. */
  statusName?: string;
  /** status-check: the status genre. Part of the key; absent is empty. */
  statusGenre?: string;
  /** status-check: reset the status when the source branch changes. */
  invalidateOnSourceUpdate?: boolean;
  /** status-check: the name the pull request shows for the check. */
  defaultDisplayName?: string;
}

/**
 * One repository policy configuration, on the whole project
 * (`ProjectConfig.repoPolicies`) or on one repository (`RepoConfig.repoPolicies`).
 * Its key is its type and where it sits, so a list holds each type once.
 */
export interface RepoPolicyConfig {
  type?: "case-enforcement" | "maximum-file-size" | "path-length" | "reserved-names";
  /** Whether the policy is on. A create sends true when the policy leaves it out. */
  isEnabled?: boolean;
  /** Whether a push that breaks the policy is refused. A create sends true when the policy leaves it out. */
  isBlocking?: boolean;
  /** case-enforcement: refuse a push that would make two paths differ only in case. */
  enforceConsistentCase?: boolean;
  /** maximum-file-size: the largest file a push may hold, in bytes. */
  maximumGitBlobSizeInBytes?: number;
  /** maximum-file-size: measure files uncompressed. */
  useUncompressedSize?: boolean;
  /** path-length: the longest path a push may hold, in characters. */
  maxPathLength?: number;
}

/** How a service connection authenticates: the scheme and its non-secret parameters. */
export interface ServiceConnectionAuthorization {
  /** The scheme, such as `WorkloadIdentityFederation`, `ServicePrincipal` or `UsernamePassword`. */
  scheme?: string;
  /** The non-secret parameters of the scheme, under the API's own names. The API returns a secret parameter as null, so a secret never belongs here. */
  parameters?: Record<string, string>;
}

/** A service connection, keyed by name in `ProjectConfig.serviceConnections`. */
export interface ServiceConnectionConfig {
  /** The connection's former name. A rename is planned as an update. */
  previously?: string;
  /** The endpoint type, such as `azurerm`, `github` or `generic`. */
  type?: string;
  /** The endpoint url. */
  url?: string;
  /** The connection's description. */
  description?: string;
  authorization?: ServiceConnectionAuthorization;
  /** The type-specific settings of the endpoint (`data` in the API), such as `subscriptionId`. */
  data?: Record<string, string>;
  /**
   * Names of the `authorization.parameters` a create takes from the environment.
   * The value of `serviceprincipalkey` comes from `AZDO_SECRET_<NAME>` for a connection
   * with one entry, and from `AZDO_SECRET_<NAME>_<PARAMETER>` when there are several.
   * A connection that uses workload identity federation has none.
   */
  secretParameters?: string[];
  /** The other projects the connection is shared into, by name. The declaring project always holds it. */
  sharedWith?: string[];
  /**
   * Which pipelines may use this resource: `"all"` for open access, or the names of exactly the
   * pipelines that may (a name with its folder, such as `\team\deploy`, when two pipelines share
   * a name). Absent means not managed. Applied by the `pipeline-permissions` cycle.
   */
  pipelines?: "all" | string[];
}

/** The approval check of an environment: who approves a deployment into it. */
export interface ApprovalCheckConfig {
  /** Users or groups by name, as the portal shows them. A name that matches no identity is an error. */
  approvers?: string[];
  /** How many of the approvers must approve. */
  minRequiredApprovers?: number;
  /** Text shown to the approvers. */
  instructions?: string;
  /** `anyOrder` or `inSequence`. */
  executionOrder?: string;
  /** Minutes the approval waits (the unit the 7.1 reference gives for a check's `timeout`). */
  timeout?: number;
}

/** The business hours check of an environment: deployments run only inside a window. */
export interface BusinessHoursCheckConfig {
  /** The days of the window, such as `Monday`. */
  businessDays?: string[];
  /** A time zone name, such as `UTC`. */
  timeZone?: string;
  /** `HH:mm`. */
  startTime?: string;
  /** `HH:mm`. */
  endTime?: string;
  /** Minutes the check waits (the unit the 7.1 reference gives for a check's `timeout`). */
  timeout?: number;
  /** Minutes between evaluations of the check. */
  retryInterval?: number;
}

/** The definition a task check runs. */
export interface TaskCheckDefinitionRef {
  id?: string;
  name?: string;
  version?: string;
}

/** A task check given in full: the way to declare a check the reference does not document. */
export interface TaskCheckConfig {
  /** The check's name, and its key on the environment: two checks with one `displayName` are refused. */
  displayName?: string;
  definitionRef?: TaskCheckDefinitionRef;
  /** The inputs of the definition, under its own names, as strings. */
  inputs?: Record<string, string>;
  /** Minutes between evaluations of the check. */
  retryInterval?: number;
  /** Minutes the check waits (the unit the 7.1 reference gives for a check's `timeout`). */
  timeout?: number;
}

/** The checks on an environment. Declaring `checks` makes the environment's checks the warden's to reconcile. */
export interface EnvironmentChecksConfig {
  approval?: ApprovalCheckConfig;
  businessHours?: BusinessHoursCheckConfig;
  tasks?: TaskCheckConfig[];
}

/** An environment, keyed by name in `ProjectConfig.environments`. A declared environment that is missing is created. */
export interface EnvironmentConfig {
  /** The environment's description. */
  description?: string;
  checks?: EnvironmentChecksConfig;
  /**
   * Which pipelines may use this resource: `"all"` for open access, or the names of exactly the
   * pipelines that may (a name with its folder, such as `\team\deploy`, when two pipelines share
   * a name). Absent means not managed. Applied by the `pipeline-permissions` cycle.
   */
  pipelines?: "all" | string[];
}

/** A variable in a variable group, keyed by name in `VariableGroupConfig.variables`. */
export interface VariableConfig {
  /** The value of a plain variable. Never set it on a secret variable: a secret's value comes from `AZDO_SECRET_<GROUP>_<NAME>`. */
  value?: string;
  /** True makes the variable secret. The API never returns a secret's value, so it is reconciled by presence. */
  secret?: boolean;
  /** True makes the variable read-only at run time. */
  isReadOnly?: boolean;
  /** On a secret variable, true rewrites its value from `AZDO_SECRET_<GROUP>_<NAME>` on every apply while declared. */
  rotate?: boolean;
}

/** A variable group, keyed by name. */
export interface VariableGroupConfig {
  /** The group's former name. A rename is planned as an update. */
  previously?: string;
  description?: string;
  /** Declaring `variables` manages the group's variables; a live variable it does not list is deleted only when `owned` lists `variable`. */
  variables?: Record<string, VariableConfig>;
  /** Other projects of the organization the group is shared with, by name. */
  sharedWith?: string[];
  /**
   * Which pipelines may use this resource: `"all"` for open access, or the names of exactly the
   * pipelines that may (a name with its folder, such as `\team\deploy`, when two pipelines share
   * a name). Absent means not managed. Applied by the `pipeline-permissions` cycle.
   */
  pipelines?: "all" | string[];
}

/**
 * A YAML pipeline (a build definition), keyed by name in `ProjectConfig.pipelines`.
 * A key may carry its folder, as `\team\deploy`, when two pipelines share a name.
 * A missing pipeline is created; a classic pipeline is reported and never written.
 */
export interface PipelineConfig {
  /** The pipeline's former name, or `\folder\name`. A rename is planned as one update. */
  previously?: string;
  /** The folder the pipeline sits in, such as `\ci`. `\` is the top. */
  folder?: string;
  /** The Azure Repos Git repository of this project the pipeline reads. Needed to create the pipeline. */
  repository?: string;
  /** The branch the pipeline reads by default, as `main` or `refs/heads/main`; it is sent as `refs/heads/main`. */
  branch?: string;
  /** The path of the YAML file in the repository, such as `/azure-pipelines.yml`. Needed to create the pipeline. */
  yamlPath?: string;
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
  /**
   * True makes the warden commit once to the new repository's `defaultBranch` when it creates the repository,
   * so the branch exists and can be the default. Needs `defaultBranch`. It applies only to a repository the
   * warden creates in that run: one that exists is never written to.
   */
  initialize?: boolean;
  /** True disables the repository (`isDisabled` in the API): it stays, and no one can read or push to it. */
  archived?: boolean;
  /** Branch policies scoped to this repository. */
  branchPolicies?: BranchPolicyConfig[];
  /** Repository policies scoped to this repository. */
  repoPolicies?: RepoPolicyConfig[];
  /**
   * Which pipelines may use this resource: `"all"` for open access, or the names of exactly the
   * pipelines that may (a name with its folder, such as `\team\deploy`, when two pipelines share
   * a name). Absent means not managed. Applied by the `pipeline-permissions` cycle.
   */
  pipelines?: "all" | string[];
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
  /** Project-wide repository policies: they apply to every repository. */
  repoPolicies?: RepoPolicyConfig[];
  repos?: Record<string, RepoConfig>;
  /** The pools this project has a queue on, keyed by pool name. */
  agentQueues?: Record<string, AgentQueueConfig>;
  serviceConnections?: Record<string, ServiceConnectionConfig>;
  environments?: Record<string, EnvironmentConfig>;
  variableGroups?: Record<string, VariableGroupConfig>;
  /** The project's YAML pipelines, keyed by name. */
  pipelines?: Record<string, PipelineConfig>;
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
