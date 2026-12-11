# Cycles

A cycle reconciles one section of the policy in one kind of scope. `reconcile` runs the cycles in the order of the table below, each once per scope that declares its section. To run a subset, give their names to `--cycles`, described in [CLI.md](CLI.md).

The rules below are what every cycle follows.

## The table

| Cycle | Scope | Verb | API area | API status | `owned` names it deletes | Terraform provider resources |
|---|---|---|---|---|---|---|
| `projects` | org | `org-unit` | `projects`, `operations` | GA | none | `azuredevops_project` |
| `repos` | project | `org-unit` | `repositories` | GA | none | `azuredevops_git_repository` |
| `pipeline-settings` | project | `policy-guardrail` | `buildGeneralSettings` | GA | none | `azuredevops_project_pipeline_settings` |
| `branch-policies` | project | `policy-guardrail` | `policyConfigurations`, `policyTypes`, `repositories`, `buildDefinitions`, `identities` | GA | `branch-policy` | `azuredevops_branch_policy_min_reviewers`, `azuredevops_branch_policy_build_validation`, `azuredevops_branch_policy_auto_reviewers`, `azuredevops_branch_policy_comment_resolution`, `azuredevops_branch_policy_work_item_linking`, `azuredevops_branch_policy_merge_types`, `azuredevops_branch_policy_status_check` |
| `repo-policies` | project | `policy-guardrail` | `policyConfigurations`, `policyTypes`, `repositories` | GA | `repo-policy` | `azuredevops_repository_policy_case_enforcement`, `azuredevops_repository_policy_max_file_size`, `azuredevops_repository_policy_max_path_length`, `azuredevops_repository_policy_reserved_names` |
| `environments` | project | `policy-guardrail` | `environments`, `checkConfigurations`, `identities` | GA for environments, preview for checks (`7.1-preview.1`) | `environment`, `environment-check` | `azuredevops_environment`, `azuredevops_check_approval`, `azuredevops_check_business_hours`, `azuredevops_check_branch_control`, `azuredevops_check_exclusive_lock`, `azuredevops_check_required_template` |
| `service-connections` | project | `identity-assignment` | `serviceEndpoints` | GA | `service-connection` | `azuredevops_serviceendpoint_*`, one resource per endpoint type (`azuredevops_serviceendpoint_azurerm`, `azuredevops_serviceendpoint_github`, `azuredevops_serviceendpoint_generic` and the rest) |
| `variable-groups` | project | `secret-material` | `variableGroups` | GA | `variable-group`, `variable` | `azuredevops_variable_group` |
| `agent-pools` | org | `org-unit` | `agentPools` | GA | none | `azuredevops_agent_pool` |
| `agent-queues` | project | `org-unit` | `agentQueues`, `agentPools` | GA | `agent-queue` | `azuredevops_agent_queue` |
| `pipeline-permissions` | project | `identity-assignment` | `pipelinePermissions`, `buildDefinitions`, `serviceEndpoints`, `environments`, `variableGroups`, `agentQueues`, `repositories` | preview (`7.1-preview.1`) | none | `azuredevops_pipeline_authorization` |

The columns:

- Scope is `org` for a cycle that runs once per organization (`org:acme`) and `project` for one that runs once per declared project (`project:acme/Platform`).
- Verb is the cross-provider governance verb from `@intentius/chant/governance` that every entry of the cycle carries, so plans from different forges and clouds group alike: `org-unit`, `policy-guardrail`, `membership`, `identity-assignment`, `audit-sink` or `secret-material`.
- API area is the area's row in `src/auth/api-versions.ts`, which holds the host and the api-version every request sends.
- API status is GA when the Azure DevOps REST reference at 7.1 offers the area at version `7.1`, and preview when it offers only a preview version there.
- The `owned` names are the types the cycle deletes when the organization's `owned` list names them. A cycle with none never deletes.
- The Terraform provider resources are the `azuredevops_*` resource names of the Azure DevOps Terraform provider for the same objects, for a reader who knows that provider.

## Rules every cycle follows

Omission is how the policy says "leave this alone". A scope without the section is not run, so when no scope declares it nothing is sent. Inside the section, a field the policy leaves out is never compared and never written, whatever its live value.

Objects are keyed by the names the policy uses, matched without regard to case as the service matches them. Where the API addresses an object by a GUID or a number, the id is looked up on read and carried to the write; an id is never compared.

A project or repository whose `previously` names a live object, while no live object has the declared name, is planned as one update whose first field is `name`. It is never a delete and a create, and it does not count against the removal cap.

A delete is planned only for a type in both the organization's `owned` list and the cycle's own column of the table. Any other delete is dropped before the plan is printed.

Before an apply, chant's `removalDeltaCap` checks each type's deletes against that type's live count, which the diff returns. A plan over `--removal-cap-fraction` (0.25 by default) is blocked, and the run exits 1 unless `--allow-guardrail-override` is given.

Live state is read through a client that sends only GET, in a dry run and in an apply alike. An API that reads by POST is the one exception. Each such request is declared with its area and path, and this page lists it beside the cycle that sends it; any other write from a read fails that scope.

Every request, retries included, counts against the run's `--request-budget`. When it runs out, the scopes not reached are listed and the run exits 3.

For the format of a plan line, see Output in [CLI.md](CLI.md). For a folded `.ts` policy each line also names where its value was written.

## projects

Scope: org. Section: `projects` under an organization, read by this cycle for the fields below; the other fields of a project belong to the cycles that own them. Verb: `org-unit`. API: `GET _apis/projects`, `POST _apis/projects` and `PATCH _apis/projects/{id}`, GA at 7.1, and `GET _apis/operations/{id}` (area `operations`, GA at 7.1) to follow the operation each write starts.

Fields of a project:

- `description`: the project's description.
- `previously`: the former name. A project that is live under that name and not under its declared name is planned as one update whose first field is `name`.
- `create`: when true, a declared project that does not exist is created. Without it a missing project is an error naming the project, and the cycle plans nothing for the organization.

The cycle never deletes. It reads every project once, looks only at the declared names, and ignores the rest, whatever `owned` holds. A project create (202) and a project update (200) both answer with an operation reference. The cycle polls `GET _apis/operations/{id}` until the status is `succeeded`. A `failed` or `cancelled` operation, or one still running after two minutes, is a failed change: the apply prints it on stderr and the run exits 3. A create sends the name, the description and the Git source control type with a process template id; the reference's create sample is the only source for that id, and the process can be changed in the portal afterwards.

Visibility is read and reported, never written. The update reference lists name, abbreviation and description as what an update changes and does not say that `visibility` is honoured. A declared project whose live visibility is `public` adds a line to the run:

```text
org:acme projects: warning: project Data is public; visibility is reported and not changed by the warden
```

The names resolve to ids on read. The id of a project is kept on the live object, used in the write, and never compared or printed. The client's `projectId` and `repositoryId` lookups read the list again when a name is missing, so a cycle that runs after a create or a rename finds the new object.

Terraform: `azuredevops_project` covers `name`, `description` and `visibility`; this cycle covers the first two.

## repos

Scope: project. Section: `repos` under a project. Verb: `org-unit`. API: `GET {project}/_apis/git/repositories` (the reference documents no paging), `POST {project}/_apis/git/repositories` with `{ name, project: { id } }`, and `PATCH {project}/_apis/git/repositories/{id}`, GA at 7.1.

Fields of a repository:

- `defaultBranch`: written as `main`, compared and sent as `refs/heads/main`. A full `refs/` name is kept as written.
- `archived`: true disables the repository (`isDisabled` in the API), false enables it. The policy says `archived` for a disabled repository, as it does for the other forges.
- `previously`: the former name; a rename is one update whose first field is `name`.

A declared repository that does not exist is created, with a second request to set `defaultBranch` or `archived` when the policy gives one. The cycle never deletes: a repository the policy does not name is in no change, and `owned` does not alter that. Repositories are addressed by id for the write; the id is read from the list and never printed or compared.

When the project does not exist under its declared name, a dry run reads it under `previously`; a project with `create: true` is read as having no repositories; otherwise the run reports the missing project. In an apply the `projects` cycle runs first, so a created or renamed project is there when this cycle runs.

Terraform: `azuredevops_git_repository` covers `name`, `default_branch` and `disabled`.

## pipeline-settings

Scope: project. Section: `pipelineSettings` under a project. Verb: `policy-guardrail`. The cycle reads and writes the booleans of `{project}/_apis/build/generalsettings`, GA at 7.1. The reference documents no organization-level form of this API, so the section exists only under a project.

The fields are the 19 the reference lists, under the API's own names. Each is an optional boolean, and any other name is refused with exit code 2. A field the policy leaves out is never compared and never sent.

- `auditEnforceSettableVar`: Write an audit log entry when a run is queued with variables that are not settable at queue time.
- `buildsEnabledForForks`: Let forked repositories build pull requests.
- `disableClassicBuildPipelineCreation`: Disable the creation of classic build pipelines.
- `disableClassicPipelineCreation`: Disable the creation of classic pipelines.
- `disableClassicReleasePipelineCreation`: Disable the creation of classic release pipelines.
- `enableShellTasksArgsSanitizing`: Sanitize the arguments of shell tasks.
- `enableShellTasksArgsSanitizingAudit`: Report the arguments sanitizing would change, without changing them (the preview of the setting above).
- `enforceJobAuthScope`: Reduce the access scope of all non-release pipelines to the current project.
- `enforceJobAuthScopeForForks`: Enforce the job authorization scope for builds of forked repositories.
- `enforceJobAuthScopeForReleases`: Reduce the access scope of all release pipelines to the current project.
- `enforceNoAccessToSecretsFromForks`: Withhold secrets from builds of forked repositories.
- `enforceReferencedRepoScopedToken`: Limit the access of all pipelines to the repositories the pipeline names.
- `enforceSettableVar`: Allow only variables marked settable at queue time to be set when a run is queued.
- `forkProtectionEnabled`: Turn on the protections for building pull requests from forks, project-wide.
- `isCommentRequiredForPullRequest`: Require a comment before a build runs on any pull request.
- `publishPipelineMetadata`: Let pipelines record metadata.
- `requireCommentsForNonTeamMemberAndNonContributors`: Require a comment before a build runs on a pull request from a non-team member who is not a contributor.
- `requireCommentsForNonTeamMembersOnly`: Require a comment before a build runs on a pull request from a non-team member.
- `statusBadgesArePrivate`: Keep anonymous users out of the status badge API of all pipelines.

The Terraform provider resource `azuredevops_project_pipeline_settings` covers six of these: `enforceJobAuthScope` (`enforce_job_scope`), `enforceJobAuthScopeForReleases` (`enforce_job_scope_for_release`), `enforceReferencedRepoScopedToken` (`enforce_referenced_repo_scoped_token`), `enforceSettableVar` (`enforce_settable_var`), `publishPipelineMetadata` (`publish_pipeline_metadata`) and `statusBadgesArePrivate` (`status_badges_are_private`). The other thirteen have no argument there.

What a run does for each declared project:

- It sends one `GET` and compares the declared fields with the response.
- When a declared field differs, an apply sends one `PATCH` whose body holds only the declared fields that differ, then one more `GET`. A project with nothing to change sends no `PATCH`.
- A field that is still different on that second read is a failed change, and the run exits 3. The same holds when the service refuses the `PATCH` with a 400, 409 or 412. The message says that an organization-level setting may hold the value.

An organization can enforce some of these settings. The warden reports such a setting as the service returns it, so a declared value that the organization overrides shows up as a difference on every run until the organization setting or the policy changes.

## branch-policies and repo-policies

Scope: project. Sections: `branchPolicies` and `repoPolicies`, each a list, on a project (the configuration covers every repository) or on one repository under `repos`. Verb: `policy-guardrail`. API: `{project}/_apis/policy/configurations`, GA at 7.1, with `GET` (paged by continuation token), `POST` to create, `PUT .../{id}` to update and `DELETE .../{id}` to delete. Type ids come from `GET {project}/_apis/policy/types`, read once per project per run whichever cycle asks first.

`branch-policies` reconciles minimum reviewers, build validation, required reviewers, comment resolution, work item linking, merge strategy and status check, and deletes `branch-policy`. `repo-policies` reconciles case enforcement, maximum file size, path length and reserved names, and deletes `repo-policy`.

### The key

A policy configuration has no name and the warden keeps no state, so each declared entry is matched to a live configuration by a natural key.

| Type | Base key | Discriminators |
|---|---|---|
| minimum reviewers, comment resolution, work item linking, merge strategy | type, scope | none |
| each repository policy | type, repository or project | none |
| build validation | type, scope, pipeline | path filters |
| status check | type, scope, `genre/name` (a null genre counts as empty) | path filters |
| required reviewers | type, scope | path filters, then the sorted reviewer set |

Scope is the repository id or `*` for the whole project, then `refName` taken exactly (branch names are case sensitive), then `matchKind` lower-cased. The default-branch form has no repository and no `refName`. A repository policy's scope has no `refName`. Path filters are an ordered list: filters apply left to right and a `!` entry excludes what came before, so they are compared in order and never sorted. Pipelines and reviewers are named in the policy and resolved to ids before matching. A build policy's `displayName` and a reviewer policy's `message` are ordinary fields.

How a match is made. Each type has a base key. One declared entry and one live configuration on a base key match, and any other difference between them, path filters and reviewers included, is an update. When either side holds more than one entry on a base key, the group is split on the discriminators in order; entries still tied are duplicates. So any edit to the only reviewer policy on a branch is an update. Changing the paths of one policy inside a group of several is a delete and a create, and without `owned` the old configuration stays and keeps enforcing; the plan says so in a warning. When a match needed a discriminator and leads to an update, the plan names the discriminator it used.

Duplicates. Two declared entries in one list with the same full key exit 2 at load, naming both entries. Two live configurations with the same full key, such as two minimum reviewers policies on one scope, are an ambiguity for that key: neither is written or deleted, and the plan names the key and both ids.

The key as text. The plan, the graph node and the `--plan-json` address all name a configuration by one string, built from the policy file alone, with no id in it:

```text
<repo or *>/<type>:<branch>[:<pipeline> | :<genre>/<name>][:paths=<p1>;<p2>][:reviewers=<r1>;<r2>]
```

`<branch>` is the `refName` for `exact`, the `refName` followed by `*` for `prefix` (a Git ref name cannot hold `*`), and `<default>` for the default branch. A repository policy's key is `<repo or *>/<type>`. The discriminators appear only where several entries of one list share a base key, so one policy on a branch keeps its short key and an edit to its paths or reviewers is an update of the same node. Examples: `*/minimum-reviewers:refs/heads/main`, `api/build-validation:refs/heads/main:api-ci`, `*/required-reviewers:refs/heads/main:paths=/src/*`, `api/maximum-file-size`. The graph node is `policy/<org>/<project>/<key>`.

### What is left alone

- A live configuration with more than one scope entry is never matched, written or deleted, even when `owned` lists its type. The plan reports it by id as a warning, so it can be split by hand into one configuration per scope.
- A configuration with `isDeleted` set is ignored.
- A configuration with `isEnterpriseManaged` is matched and never written or deleted. When the policy declares its key and a field differs, the plan says why nothing is sent.
- A configuration on a repository the policy does not declare with the section, or a project-wide one when the project does not declare the section, is outside the cycle: it is not matched, not counted and not deleted.

### Fields

Every entry takes `type`, `isEnabled` and `isBlocking`. A branch policy also takes `refName` (`main` is sent as `refs/heads/main`; a name starting with `refs/` is kept) and `matchKind` (`exact`, the default, `prefix`, or `defaultBranch` with no `refName`, on the project only). `matchKind` is sent lower-case, as the reference's samples send it, and the service's `Exact` matches a declared `exact`. A create sends `isEnabled` and `isBlocking` as true when the policy leaves them out; otherwise both are fields like any other, compared only when declared.

| Type | Fields (API setting in brackets where the name differs) |
|---|---|
| `minimum-reviewers` | `minimumApproverCount`, `creatorVoteCounts`, `allowDownvotes`, `resetOnSourcePush`, `resetRejectionsOnSourcePush`, `requireVoteOnLastIteration`, `requireVoteOnEachIteration`, `blockLastPusherVote` |
| `build-validation` | `pipeline` (`buildDefinitionId`), `displayName`, `queueOnSourceUpdateOnly`, `manualQueueOnly`, `validDuration`, `pathFilters` (`filenamePatterns`) |
| `required-reviewers` | `reviewers` (`requiredReviewerIds`), `minimumApproverCount`, `creatorVoteCounts`, `message`, `pathFilters` (`filenamePatterns`) |
| `comment-resolution`, `work-item-linking` | none |
| `merge-strategy` | `allowSquash`, `allowNoFastForward`, `allowRebase`, `allowRebaseMerge` |
| `status-check` | `statusName`, `statusGenre`, `invalidateOnSourceUpdate`, `defaultDisplayName`, `pathFilters` (`filenamePatterns`) |
| `case-enforcement` | `enforceConsistentCase` |
| `maximum-file-size` | `maximumGitBlobSizeInBytes`, `useUncompressedSize` |
| `path-length` | `maxPathLength` |
| `reserved-names` | none |

A field of another type is refused at load with exit code 2, and so is an entry without `type`, a `build-validation` without `pipeline`, a `required-reviewers` without `reviewers` and a `status-check` without `statusName`. Settings keys are read without regard to case, since the reference's samples spell some two ways (`maximumGitBlobSizeInBytes` and `MaximumGitBlobSizeInBytes`), and an update keeps the spelling the service returned.

### Names and ids

Each type is found in `policy/types` by its display name: "Minimum number of reviewers" (or "Minimum approval count", as the reference's samples call it), "Build", "Required reviewers", "Comment requirements", "Work item linking", "Require a merge strategy", "Status", "Git repository settings", "File size restriction", "Path Length restriction" and "Reserved names restriction". A declared type the project's `policy/types` does not list is an error naming the type; the other entries still reconcile.

A pipeline is found in `GET {project}/_apis/build/definitions` (area `buildDefinitions`, GA at 7.1) by name without regard to case, or by folder and name (`\folder\name`) when two pipelines share a name. A reviewer is found with `GET _apis/identities?searchFilter=General` on the `vssps` host (area `identities`, GA at 7.1) by display name, account, mail address, or a group's name without its `[scope]\` prefix; reviewers on a live configuration that the policy does not name are shown by the display names one `GET _apis/identities?identityIds=...` returns. A repository is found in the project's repository list; one declared under `repos` that does not exist yet is read as having no configurations, and the `repos` cycle, which runs first, creates it in an apply. A name that matches nothing, or a pipeline or reviewer name that matches several, is an error naming it: the entry is left out of the plan, no configuration of its type in its list is deleted, the other entries still reconcile, and the run exits 2.

### Writes

A create sends `POST` with `isEnabled`, `isBlocking`, `type: { id }` and `settings` holding the declared settings and one scope entry. An update sends `PUT` of the whole configuration: the settings as they were read, with the changed fields set, and the scope unchanged. A delete sends `DELETE` by id, only when the organization's `owned` lists the cycle's type, and the deletes count toward the removal cap against the type's live count in the cycle's reach.

Terraform: `branch-policies` covers `azuredevops_branch_policy_min_reviewers`, `azuredevops_branch_policy_build_validation`, `azuredevops_branch_policy_auto_reviewers`, `azuredevops_branch_policy_comment_resolution`, `azuredevops_branch_policy_work_item_linking`, `azuredevops_branch_policy_merge_types` and `azuredevops_branch_policy_status_check`. `repo-policies` covers `azuredevops_repository_policy_case_enforcement`, `azuredevops_repository_policy_max_file_size`, `azuredevops_repository_policy_max_path_length` and `azuredevops_repository_policy_reserved_names`.

## agent-pools and agent-queues

Agent pools belong to the organization and queues belong to a project, and a cycle runs in one kind of scope, so this area is two cycles. `agent-pools` runs once per organization and `agent-queues` once per declared project. `agent-pools` is listed first, so in an apply a pool it creates is there when a queue is added on it.

### agent-pools

Scope: org. Section: `agentPools` under an organization, keyed by pool name. Verb: `org-unit`. API: `GET _apis/distributedtask/pools` (read with `poolType=automation`; the reference documents no paging), `POST _apis/distributedtask/pools` and `PATCH _apis/distributedtask/pools/{poolId}`, GA at 7.1.

Fields of a pool:

- `autoProvision`: whether the service puts a queue on this pool in every project.
- `autoUpdate`: whether the agents of the pool update themselves.
- `create`: when true, a declared pool that does not exist is created with the declared fields.

A declared pool that does not exist is an error naming it, unless it sets `create: true`. A pool the service hosts (`isHosted`, such as `Azure Pipelines`) is never written: naming one is fine, and declaring `autoProvision` or `autoUpdate` on one stops the run with exit code 2. The cycle never deletes a pool, and a pool the policy does not name is in no change, whatever `owned` holds. Deployment pools are a different object and are not read.

Managed DevOps Pools are Azure Resource Manager resources (`Microsoft.DevOpsInfrastructure/pools`) and are outside this cycle, which holds only the Azure DevOps side.

Terraform: `azuredevops_agent_pool` covers `name`, `auto_provision` and `auto_update`; this cycle covers the last two and creation.

### agent-queues

Scope: project. Section: `agentQueues` under a project, keyed by the name of the pool the project has a queue on. A queue is named after its pool and has no field of its own: listing the pool is the declaration. Verb: `org-unit`. API: `GET {project}/_apis/distributedtask/queues` (no paging documented), `POST {project}/_apis/distributedtask/queues?authorizePipelines=false` with `{ name, pool: { id } }`, and `DELETE {project}/_apis/distributedtask/queues/{queueId}`, GA at 7.1. A queue has no update call. The cycle also reads `GET _apis/distributedtask/pools` to learn which pools have `autoProvision`.

A missing queue is added with `authorizePipelines=false`, so adding a queue never opens it to every pipeline. A queue on a pool that does not exist yet is planned with a warning; in an apply the add fails naming the pool when `agent-pools` has not created it.

A live queue the policy does not name is deleted only when the organization's `owned` lists `agent-queue`. Two kinds of queue are never deleted: the queue of a hosted pool, and the queue of a pool with `autoProvision`, which the service puts in every project. A project that omits such a queue shows no drift, and the plan says why:

```text
project:acme/Platform agent-queues: warning: queue build is provisioned by pool build (autoProvision) and is not removed
```

The queue ids are read, kept on the live object and never compared or printed. `agentQueueId` in `src/cycles/agent-queues.ts` turns a project and a queue name into the id, reading the project's queues once and again on a miss, for cycles that address a queue by id.

Terraform: `azuredevops_agent_queue` covers the project's queue on a pool.

## service-connections

Scope: project. Section: `serviceConnections` under a project, keyed by connection name. Verb: `identity-assignment`. Area: service endpoints, GA at 7.1. `owned` name: `service-connection`.

The routes, as the 7.1 reference gives them: the list is project-scoped (`GET {project}/_apis/serviceendpoint/endpoints`, read with `includeFailed` so a connection that is not ready is not taken for a missing one, no paging documented). Every write addresses the organization: `POST _apis/serviceendpoint/endpoints` creates, `PUT _apis/serviceendpoint/endpoints/{id}` updates, `PATCH` on the same path shares the connection into more projects (the body is a list of project references), and `DELETE ...?projectIds=` removes it from the listed projects.

The fields:

- `type`, `url`, `description`: as the API names them.
- `authorization.scheme` and `authorization.parameters`: the scheme and its non-secret parameters.
- `data`: the type-specific settings, such as `subscriptionId`.
- `secretParameters`: the names of the authorization parameters that hold a secret. They are read only when the connection is created, from the environment.
- `sharedWith`: the other projects the connection is shared into, by project name. The project that declares the connection always holds it, so listing that project changes nothing.
- `previously`: the former name; a rename is one update whose first field is `name`.

A field the policy leaves out is never compared and never written.

Workload identity federation is the scheme to use: a connection with `authorization.scheme: WorkloadIdentityFederation` holds no secret, so the warden reconciles all of it, including the create. A connection that uses a secret reconciles everything except the secret. The API returns a secret as null, so the warden cannot compare it, and it never diffs a field the API returns as null. Whether the secret exists is whether the connection exists.

Creating a connection that has `secretParameters` reads each secret from the environment before the first request. With one entry the variable is `AZDO_SECRET_<NAME>`, with `<NAME>` the connection name in upper case and every character that is not a letter or digit replaced by an underscore (`registry-pull` reads `AZDO_SECRET_REGISTRY_PULL`). With several entries each variable adds the parameter: `AZDO_SECRET_<NAME>_<PARAMETER>`. A missing or empty variable fails the change with a message that names it, and nothing is created. A dry run prints a warning for the same case. The secret never appears in a plan, a log line or a `--plan-json` part, and an update never sends one: an update repeats the parameters as the API returned them (secrets as null) with the declared non-secret changes. Rotating a secret is outside the warden: change it in Azure DevOps or delete the connection and let a run create it again.

Sharing and deleting:

- Sharing into a project sends one `PATCH` with a project reference. Removing a project from `sharedWith` sends one `DELETE` with that project's id in `projectIds`.
- A connection the policy does not name is removed from the declaring project only when the organization's `owned` lists `service-connection`. Removing the last project reference deletes the connection.
- A delete sends `projectIds` and never `deep`, so the service principal in Microsoft Entra that a connection may have created stays.
- Declare a connection in the project that owns it and share it with `sharedWith`. A project that only receives a share and also declares the connection manages the same object from two places.

The cycle reads, reports and does not write:

- `isReady` and `operationStatus`: a connection with `isReady` false is a warning line that names it and its `operationStatus`. A service connection has no `isDisabled` field.
- A federated connection whose issuer is on `vstoken.dev.azure.com` is a warning line: that issuer retires on 2027-07-01.

The name-to-id lookup (`serviceConnectionId` in `src/cycles/_connections.ts`) is shared, for a cycle that attaches something to a connection.

Terraform: the provider has one `azuredevops_serviceendpoint_<type>` resource per endpoint type; `type`, `url`, `description`, the authorization settings and `data` of this cycle are the arguments those resources take.

## variable-groups

Scope: project. Section: `variableGroups` under a project, keyed by group name. Verb: `secret-material`. Area: variable groups, GA at 7.1. `owned` names: `variable-group` and `variable`.

The routes, as the 7.1 reference gives them: list and get are project-scoped (`GET {project}/_apis/distributedtask/variablegroups` and `.../{groupId}`), while add, update and delete address the organization (`POST _apis/distributedtask/variablegroups`, `PUT _apis/distributedtask/variablegroups/{groupId}`, `DELETE _apis/distributedtask/variablegroups/{groupId}?projectIds=...`). The list pages by `continuationToken`. The cycle's name-to-id lookup, `variableGroupId` in `src/cycles/_variable-groups.ts`, is the one other cycles use to resolve a group by name.

The fields of a group:

- `description`: compared and written in full.
- `variables`: a map of variable name to `value`, `secret`, `isReadOnly` and `rotate`. Declaring `variables` manages the group's variables; leaving it out leaves every variable alone.
- `sharedWith`: the other projects the group is shared with, by name, kept in `variableGroupProjectReferences`. The project that declares the group always holds it, so listing that project changes nothing.
- `previously`: the former name; a rename is one update whose first field is `name`.

A field the policy leaves out is never compared and never written. A variable has the `variable` type and the key `<group>/<variable>`.

Secret variables. The API never returns a secret variable's value: it comes back as `{ "value": null, "isSecret": true }`. A secret variable is therefore reconciled by presence and by its non-secret settings (`secret` itself and `isReadOnly`). Declare it with `secret: true` and no value; a policy that gives a secret a value is refused. A secret is written in three cases only: it is created, a plain variable is declared secret, or `rotate: true` is declared on it. In each the value is read from the environment variable `AZDO_SECRET_<GROUP>_<NAME>`, with the group and variable names in upper case and every character that is not a letter or digit replaced by an underscore (variable `api-key` in group `app` reads `AZDO_SECRET_APP_API_KEY`). A missing or empty variable fails the change with a message that names it, and a group create fails before any request, so nothing is half made. `rotate` is planned as an update on every run while it is declared, so remove it once the new value is in place. No secret value appears in a plan, a log line, an error, a change entry or a `--plan-json` part; an error that echoes one is redacted. A live variable that is secret while the policy declares it plain (or the reverse) is a plan line on `secret`, such as `secret: true -> false`, and prints no value. A variable that stops being secret needs a `value` in the policy.

Whole-group updates. An update is a `PUT` of the whole group, and a variable left out of the body is removed. Each write therefore reads the group again, sends every variable back as the API returned it (a secret with its null value, which the service keeps) and changes only what the entry names. A live variable the policy does not declare survives an update, secret or not.

Deleting:

- A live variable the policy does not declare is removed only when the organization's `owned` lists `variable`, and only in a group that declares `variables`.
- A live group the policy does not name is removed from the declaring project only when `owned` lists `variable-group`. The delete sends this project's id in `projectIds`, so a group shared into other projects stays there.
- A group is created with its variables in one `POST`, because the service does not accept a group with none; a policy group with no variables cannot be created.

Key Vault links. A group whose live `type` is not `Vsts` (a group linked to Azure Key Vault) is read and reported as `warning: variable group 'name' has type ...`, and the cycle never writes or deletes it or its variables, even when `owned` lists the types and the policy declares it. The 7.1 reference defines `type` as a free string and `providerData` as an empty object, so the shape of a linked group is not documented, and the warden does not guess at it.

## environments

Scope: project. Section: `environments` under a project, keyed by environment name. Verb: `policy-guardrail`. API: `{project}/_apis/distributedtask/environments` (list, create, update, delete), GA at 7.1, and `{project}/_apis/pipelines/checks/configurations` (list, create, update, delete), which the 7.1 reference offers only as `7.1-preview.1`. The checks half of this cycle therefore runs on a preview API. Approver names are read from `_apis/identities` on the `vssps.dev.azure.com` host, GA at 7.1.

Fields of an environment:

- `description`: the environment's description. A declared environment that does not exist is created, with its description when given. There is no `create` field and no rename.
- `checks`: the checks on the environment. Declaring `checks` makes the environment's checks the warden's to reconcile. An environment without `checks` has its checks neither read nor written.

Fields of `checks`:

- `approval`: `approvers` (users or groups by name), `minRequiredApprovers`, `instructions`, `executionOrder` (`anyOrder` or `inSequence`) and `timeout`. Each name is looked up with `GET _apis/identities?searchFilter=General&filterValue=<name>` and must equal one identity's display name, account name or mail address, without regard to case; a group's display name also matches without its `[scope]\` prefix. A name that matches none, or more than one, is an error naming it, and the run writes nothing for that project. The approvers are compared as a set of names and the ids are never compared or printed. Settings the policy does not declare, such as `blockedApprovers`, are carried over unchanged on an update.
- `businessHours`: `businessDays` (a list of day names), `timeZone`, `startTime` and `endTime`, each reconciled on its own, and optionally `timeout` and `retryInterval`. The cycle writes a Task Check whose definition is `evaluateBusinessHours`, as the reference's sample does.
- `tasks`: a list of Task Checks the author gives in full: `displayName`, `definitionRef` (`id`, `name`, `version`), `inputs`, `retryInterval` and `timeout`. This is how a check the reference does not document, such as branch control, exclusive lock or required template, is declared. Two entries with one `displayName` (compared without regard to case) on an environment are refused at load with exit code 2.

The reference documents two check types by id, Approval (`8c6f20a7-a545-4486-9777-f762fafe0d4d`) and Task Check (`fe1de3ee-a436-41b4-bb20-f6eb4cb879a7`), and one task check definition, business hours. Of the checks the portal offers, only approval and business hours have a documented shape in the policy. The others are declared under `tasks`.

A check has no name in the API, so the cycle keys it by what identifies it. The plan prints the key after the environment: `prod/approval`, `prod/business-hours` and `prod/task:<displayName>`. An environment has one approval and one business hours check; if the service lists several of one kind, the one with the lowest id is managed and the run warns about the rest.

Checks are listed with `resourceType=environment`, `resourceId=<id>` and `$expand=settings`, and the diff covers each declared field of `settings` and `timeout`. `timeout` is a number of minutes: the reference describes it as "Timeout in minutes for the check", and the cycle sends the number as given. The reference's samples use `43200`, which is 30 days in minutes. This unit has not been confirmed against a real organization.

A live check that the policy does not model appears as a warning in the plan and is never changed or deleted: a check of another type, and a Task Check whose `displayName` is not declared under `tasks` and that is not a business hours check.

```text
project:acme/Platform environments: warning: environment prod: task check 'Exclusive lock' is not declared under checks.tasks and is left as it is
```

Deletes. An environment the policy does not name is deleted only when `owned` lists `environment`. On an environment that declares `checks`, a live approval or business hours check that the policy does not declare, or a declared one that is no longer there, is deleted only when `owned` lists `environment-check`. Each type's deletes are checked against that type's live count by the removal cap; for `environment-check` the count is the managed checks on the declared environments that declare `checks`.

Other cycles that address an environment by name use `environmentId` in `src/cycles/_environments.ts`, which reads the list once per client and project and again on a miss.

Terraform: `azuredevops_environment` covers `name` and `description`. The approval and business hours checks are `azuredevops_check_approval` (approvers, `minimum_required_approvers`, `instructions`, `requester_can_approve`, `timeout`) and `azuredevops_check_business_hours` (the days, the two times, the time zone and `timeout`). Branch control, exclusive lock and required template are `azuredevops_check_branch_control`, `azuredevops_check_exclusive_lock` and `azuredevops_check_required_template`; here they are declared under `tasks`. The warden does not write `requester_can_approve`.

## pipeline-permissions

Scope: project. Fields: `pipelines` on a service connection, an environment, a variable group, an agent queue (under `agentQueues`) and a repository (under `repos`). Verb: `identity-assignment`. API: `GET` and `PATCH {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}`, which the 7.1 reference offers only as `7.1-preview.1`. This cycle therefore runs on a preview API, and the version is in the client's table in `src/auth/api-versions.ts`. The cycle runs after the cycles that create the resources it addresses.

The permission is declared on the resource it protects:

```yaml
serviceConnections:
  azure-prod:
    pipelines: [deploy-api]   # only these pipelines
environments:
  prod:
    pipelines: all            # open access
```

- `pipelines: all` authorizes every pipeline (`allPipelines.authorized` true).
- `pipelines: [names]` sets `allPipelines.authorized` to false and authorizes exactly the named pipelines. A live pipeline the list leaves out is de-authorized in the same `PATCH`, and an empty list de-authorizes all of them. A resource that is open to all pipelines while the policy lists names gets a plan line for `allPipelines: true -> false` and the warning `open access is being closed`.
- An absent `pipelines` field means the resource's permissions are not read or written.

The plan keys an entry `<kind>/<name>` with `resourceType` `pipeline-permission`: `service-connection/azure-prod`, `environment/prod`, `variable-group/app-settings`, `agent-queue/build` and `repository/api`. Its fields are `allPipelines` and `pipelines` (the names of the pipelines authorized one by one). The cycle only updates a permission. It deletes nothing, so no `owned` name applies, and `owned: [pipeline-permission]` has no effect.

Names and ids. A resource is found by name through the lookups its own cycle shares (`serviceConnectionId`, `environmentId`, `variableGroupId`, `agentQueueId`, and the client's `repositoryId`). A pipeline name is resolved to a definition id through `GET {project}/_apis/build/definitions` (area `buildDefinitions`), the read the policy cycles use, by name without regard to case or by `\folder\name` when two pipelines share a name. A name that matches nothing, or several pipelines, is an error naming it: the resource is left out of the plan, the other resources still reconcile, and the run exits 2. A resource that does not exist yet (a dry run before the cycle that creates it) is reported in a warning and picked up in the apply. Ids are never compared or printed.

The `resourceType` values the cycle sends, and where each was confirmed:

| `resourceType` | Resource | Resource id | Confirmed by |
|---|---|---|---|
| `endpoint` | service connection | the endpoint's id | Terraform provider documentation for `azuredevops_pipeline_authorization` (`type` accepts `endpoint`) and its source, which validates `type` against `endpoint`, `queue`, `variablegroup`, `environment` and `repository` |
| `environment` | environment | the environment's number | the same documentation and source |
| `variablegroup` | variable group | the group's number | the same documentation and source |
| `queue` | agent queue | the queue's number (not the pool's) | the 7.1 reference, whose sample response has `"type": "queue"`, and the same Terraform documentation and source |
| `repository` | Git repository | `{projectId}.{repositoryId}` | the same Terraform documentation and source, which builds the id as the project id, a dot and the repository id |

The 7.1 reference types `resourceType` as a plain string and shows only `queue` in its samples, so the other four values rest on the Terraform provider. None of the five was checked against a live organization by this repository, and `just e2e-live` does not exercise this cycle. `securefile` is not in the table and is not accepted: neither the reference's samples nor the Terraform provider's accepted values name it, so a policy has no `pipelines` field on a secure file.

Terraform: `azuredevops_pipeline_authorization` takes the resource's `type` and id, and a `pipeline_id` for one pipeline or none for all pipelines. Its documentation notes that "All Pipeline Authorization" wins over a per-pipeline authorization, which is why this cycle turns `allPipelines` off when the policy lists pipelines.

## Not held

Some of the strongest controls in Azure DevOps have no documented REST API, so no cycle reads or writes them, and a clean `reconcile` says nothing about them. `azure-devops-warden report` lists every row below, with the page to check it on (see [CLI.md](CLI.md)). The list lives in one table in `src/report/not-held.ts`, and a test checks that this page and the report carry every row.

| Setting | Where to check it | Why the warden does not hold it |
|---|---|---|
| Third-party application access via OAuth | Organization settings > Policies > Application connection policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/change-application-access-policies) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| SSH authentication | Organization settings > Policies > Application connection policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/change-application-access-policies) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Log audit events | Organization settings > Policies > Security policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/audit/azure-devops-auditing) | The switch that turns audit logging on sits on the organization Policies page, which has no documented REST API. |
| Restrict personal access token creation | Organization settings > Policies > Security policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/manage-pats-with-policies-for-administrators) | The organization Policies page has no documented REST API, so the restriction can be neither read nor written. |
| External guest access | Organization settings > Policies > User policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/add-external-user) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Request access | Organization settings > Policies > User policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/disable-request-access-policy) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Tenant personal access token policies (global PAT creation, full-scoped PATs, maximum lifespan, glob PATs) | Organization settings > Microsoft Entra > Tenant policies (set by a tenant administrator); [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/manage-pats-with-policies-for-administrators) | These policies belong to the Microsoft Entra tenant and have no documented REST API in Azure DevOps. |
| Advanced Security enablement for the organization | Organization settings > Repositories > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | Advanced Security enablement has no documented REST API at the organization level. |
| Advanced Security enablement for a project | Project settings > Repos > Repositories > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | Advanced Security enablement has no documented REST API at the project level. |
| Advanced Security enablement for a repository | Project settings > Repos > Repositories > the repository > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | Advanced Security enablement has no documented REST API at the repository level. |
| Copilot code review enablement | Organization settings > Repos > Repositories, then the project and repository settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/git/copilot-code-reviews) | The organization, project and repository switches for Copilot code review have no documented REST API. |
| Artifacts public-registry protection (externally sourced versions from upstream sources) | Artifacts > the feed > Feed settings > Upstream sources; [documentation](https://learn.microsoft.com/en-us/azure/devops/artifacts/concepts/upstream-behavior) | The protection that blocks externally sourced versions of a package has no documented REST API. |
