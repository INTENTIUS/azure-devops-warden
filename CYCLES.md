# Cycles

A cycle reconciles one section of the policy in one kind of scope. `reconcile` runs the cycles in the order of the table below, each once per scope that declares its section, and `--cycles` picks a subset by name ([CLI.md](CLI.md)).

## The table

| Cycle | Scope | Verb | Endpoints | api-version | Preview | `owned` names | Terraform provider resources |
|---|---|---|---|---|---|---|---|
| `projects` | org | `org-unit` | `GET` and `POST _apis/projects`, `PATCH _apis/projects/{id}`, `GET _apis/operations/{id}` | `7.1` | no | none | `azuredevops_project` |
| `repos` | project | `org-unit` | `GET` and `POST {project}/_apis/git/repositories`, `PATCH` and `GET {project}/_apis/git/repositories/{id}`, `POST {project}/_apis/git/repositories/{id}/pushes`, `GET _apis/projects` | `7.1` | no | none | `azuredevops_git_repository` |
| `pipeline-settings` | project | `policy-guardrail` | `GET` and `PATCH {project}/_apis/build/generalsettings` | `7.1` | no | none | `azuredevops_project_pipeline_settings` |
| `pipelines` | project | `org-unit` | `GET` and `POST {project}/_apis/build/definitions`, `GET`, `PUT` and `DELETE {project}/_apis/build/definitions/{id}`, `GET {project}/_apis/git/repositories` | `7.1` | no | `pipeline` | `azuredevops_build_definition` |
| `branch-policies` | project | `policy-guardrail` | `GET` and `POST {project}/_apis/policy/configurations`, `PUT` and `DELETE {project}/_apis/policy/configurations/{id}`, `GET {project}/_apis/policy/types`, `GET {project}/_apis/git/repositories`, `GET {project}/_apis/build/definitions`, `GET _apis/identities` on `vssps.dev.azure.com` | `7.1` | no | `branch-policy` | `azuredevops_branch_policy_min_reviewers`, `azuredevops_branch_policy_build_validation`, `azuredevops_branch_policy_auto_reviewers`, `azuredevops_branch_policy_comment_resolution`, `azuredevops_branch_policy_work_item_linking`, `azuredevops_branch_policy_merge_types`, `azuredevops_branch_policy_status_check` |
| `repo-policies` | project | `policy-guardrail` | `GET` and `POST {project}/_apis/policy/configurations`, `PUT` and `DELETE {project}/_apis/policy/configurations/{id}`, `GET {project}/_apis/policy/types`, `GET {project}/_apis/git/repositories` | `7.1` | no | `repo-policy` | `azuredevops_repository_policy_case_enforcement`, `azuredevops_repository_policy_max_file_size`, `azuredevops_repository_policy_max_path_length`, `azuredevops_repository_policy_reserved_names` |
| `environments` | project | `policy-guardrail` | `GET` and `POST {project}/_apis/distributedtask/environments`, `PATCH` and `DELETE {project}/_apis/distributedtask/environments/{id}`, `GET _apis/identities` on `vssps.dev.azure.com`; checks: `GET` and `POST {project}/_apis/pipelines/checks/configurations`, `PATCH` and `DELETE {project}/_apis/pipelines/checks/configurations/{id}` | `7.1`; checks `7.1-preview.1` | yes, for checks | `environment`, `environment-check` | `azuredevops_environment`, `azuredevops_check_approval`, `azuredevops_check_business_hours`; under `tasks`: `azuredevops_check_branch_control`, `azuredevops_check_exclusive_lock`, `azuredevops_check_required_template` |
| `service-connections` | project | `identity-assignment` | `GET {project}/_apis/serviceendpoint/endpoints`, `POST _apis/serviceendpoint/endpoints`, `PUT`, `PATCH` and `DELETE _apis/serviceendpoint/endpoints/{id}`, `GET _apis/projects` | `7.1` | no | `service-connection` | one `azuredevops_serviceendpoint_<type>` per endpoint type, such as `azuredevops_serviceendpoint_azurerm`, `azuredevops_serviceendpoint_github` and `azuredevops_serviceendpoint_generic` |
| `variable-groups` | project | `secret-material` | `GET {project}/_apis/distributedtask/variablegroups` and `.../{id}`, `POST _apis/distributedtask/variablegroups`, `PUT` and `DELETE _apis/distributedtask/variablegroups/{id}`, `GET _apis/projects` | `7.1` | no | `variable-group`, `variable` | `azuredevops_variable_group`, `azuredevops_variable_group_variable` |
| `agent-pools` | org | `org-unit` | `GET` and `POST _apis/distributedtask/pools`, `PATCH _apis/distributedtask/pools/{poolId}` | `7.1` | no | none | `azuredevops_agent_pool` |
| `agent-queues` | project | `org-unit` | `GET` and `POST {project}/_apis/distributedtask/queues`, `DELETE {project}/_apis/distributedtask/queues/{queueId}`, `GET _apis/distributedtask/pools` | `7.1` | no | `agent-queue` | `azuredevops_agent_queue` |
| `pipeline-permissions` | project | `identity-assignment` | `GET` and `PATCH {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}`; name lookups: `GET` on `build/definitions`, `serviceendpoint/endpoints`, `distributedtask/environments`, `distributedtask/variablegroups`, `distributedtask/queues` and `git/repositories` under `{project}/_apis` | `7.1-preview.1` for permissions, `7.1` for the lookups | yes | none | `azuredevops_pipeline_authorization` |

Two cycles run on a preview API, because the `7.1` REST reference offers those endpoints only as `7.1-preview.1`. The checks half of `environments` uses the check configurations API, and `pipeline-permissions` uses the pipeline permissions API. `report` marks both in its Held table. Every other endpoint is generally available at `7.1`.

Each cycle in the table, `pipeline-permissions` included, also writes its own sections when `dump` turns a project's live state into a policy ([CLI.md](CLI.md)). It reads with the same GET requests listed here.

How to read the columns. Scope `org` means the cycle runs once per organization (`org:acme`), and `project` means once per declared project (`project:acme/Platform`). The verb is the governance verb from `@intentius/chant/governance` that each of the cycle's plan entries carries, so plans from different forges and clouds group alike. Every endpoint is on `dev.azure.com/{org}` unless the row names `vssps.dev.azure.com`, and each request sends the api-version of its area as `src/auth/api-versions.ts` lists it. The `owned` names are the types a cycle deletes once the organization's `owned` list names them; a cycle with none never deletes. The last column names the resources of the Azure DevOps Terraform provider (`microsoft/azuredevops`) that cover the same settings, for a reader who knows that provider.

## Rules every cycle follows

Omission is how the policy says "leave this alone". A scope without the section is not run, so when no scope declares it nothing is sent. Inside the section, a field the policy leaves out is never compared and never written, whatever its live value.

Objects are keyed by the names the policy uses, matched without regard to case as the service matches them. Where the API addresses an object by a GUID or a number, the cycle looks the id up on read and carries it to the write. No id is ever compared or printed.

A project, repository, pipeline, service connection or variable group whose `previously` names a live object, while no live object has the declared name, is planned as one update whose first field is `name`. That rename is never a delete and a create, and it does not count against the removal cap.

A delete is planned only for a type that appears in both the organization's `owned` list and the cycle's own column of the table. Any other delete is dropped before the plan is printed.

Before an apply, chant's `removalDeltaCap` checks each type's deletes against that type's live count, which the diff returns. A plan over `--removal-cap-fraction` (0.25 by default) is blocked, and the run exits 1 unless `--allow-guardrail-override` is given.

Live state is read through a client that sends only GET, in a dry run and in an apply alike. A cycle that tried to write while reading would fail its scope. Every request, retries included, counts against the run's `--request-budget`; when the budget runs out, the scopes not reached are listed and the run exits 3.

[CLI.md](CLI.md) gives the format of a plan line. For a folded `.ts` policy each line also names where its value was written.

## projects

The `projects` section under an organization names its projects. This cycle reads three of a project's fields, and the other fields belong to the cycles that own them:

| Field | Meaning |
|---|---|
| `description` | The project's description. |
| `previously` | The former name. A project that is live under that name and not under its declared name is planned as one update whose first field is `name`. |
| `create` | When true, a declared project that does not exist is created. Without it a missing project is an error naming the project, and the cycle plans nothing for the organization. |

The cycle never deletes. It reads every project once, looks only at the declared names, and ignores the rest whatever `owned` holds.

Both a create (202) and an update (200) answer with an operation reference, and the cycle polls `GET _apis/operations/{id}` until the status is `succeeded`. An operation that ends `failed` or `cancelled`, or is still running after two minutes, is a failed change: the apply prints it on stderr and the run exits 3. A create sends the name, the description and the Git source control type with the process template id from the create sample in the reference, which is the Scrum process; the process can be changed in the portal afterwards.

The warden reads visibility and never writes it. The update reference names only the name, the abbreviation and the description as fields an update changes. A declared project whose live visibility is `public` adds a warning line:

```text
org:acme projects: warning: project Data is public; visibility is reported and not changed by the warden
```

The client's `projectId` and `repositoryId` lookups read the list again when a name is missing, so a cycle that runs after a create or a rename finds the new object.

`azuredevops_project` in Terraform has `name`, `description` and `visibility`; the warden holds the first two.

## repos

A project's `repos` section is keyed by repository name. The list call documents no paging, a create sends `{ name, project: { id } }`, and a write addresses the repository by the id read from the list.

| Field | Meaning |
|---|---|
| `defaultBranch` | Written as `main`, compared and sent as `refs/heads/main`. A full `refs/` name is kept as written. The branch must exist in the repository, or the repository is created with `initialize`. |
| `initialize` | True makes the warden commit once to `defaultBranch` when it creates the repository, so the branch exists. It needs `defaultBranch`. |
| `archived` | True disables the repository (`isDisabled` in the API), false enables it. The policy says `archived` for a disabled repository, as the policies of the other forges do. |
| `previously` | The former name; a rename is one update whose first field is `name`. |

A declared repository that does not exist is created, with a second request to set `defaultBranch` or `archived` when the policy gives one. A repository the policy does not name is in no change, and `owned` does not alter that.

The service sets a default branch only to a branch the repository has, and a repository with no commits has none. On an existing repository like that, the change fails with the service's `TF401020` message naming the ref, and the run exits 3. The warden creates repositories empty, so a `defaultBranch` declared on a new one cannot be set until the branch exists. The plan says so in a warning, the create is sent without the default branch, and the run exits 0. Once someone has pushed the branch, a later run sets it.

With `initialize: true` and a `defaultBranch`, a new repository is made in one apply. After the create, the warden sends one push to `POST {project}/_apis/git/repositories/{id}/pushes`. It names `refs/heads/<branch>` with an old object id of forty zeros, and carries one commit, `Initial commit`, that adds `/README.md` holding `# <repository name>`. That call takes the `vso.code_write` scope, which the `vso.code_manage` scope of this cycle includes. The warden then reads the repository and sets the default branch only if the service has not already made the pushed branch the default. `archived` is written last, because a disabled repository takes no push.

The push belongs to the create and to nothing else. A repository that exists is never pushed to, whatever it declares, and no file content is written after that first commit. The old object id of zeros says the branch is new, so the push cannot move a branch that is there.

When the project does not exist under its declared name, a dry run reads it under `previously`; a project with `create: true` is read as having no repositories; any other missing project is reported. In an apply the `projects` cycle runs first, so a created or renamed project is there when this cycle runs.

The provider's `azuredevops_git_repository` sets `name`, `default_branch` and `disabled` among its arguments.

## pipeline-settings

A project's `pipelineSettings` section holds the booleans of `{project}/_apis/build/generalsettings` under the API's own names. The reference documents no organization-level form of this API, so the section exists only under a project. Each of the 19 fields is optional, and any other name is refused with exit code 2.

| Field | Effect when true | Terraform argument |
|---|---|---|
| `auditEnforceSettableVar` | Write an audit log entry when a run is queued with variables that are not settable at queue time. | none |
| `buildsEnabledForForks` | Let forked repositories build pull requests. | none |
| `disableClassicBuildPipelineCreation` | Disable the creation of classic build pipelines. | none |
| `disableClassicPipelineCreation` | Disable the creation of classic pipelines. | none |
| `disableClassicReleasePipelineCreation` | Disable the creation of classic release pipelines. | none |
| `enableShellTasksArgsSanitizing` | Sanitize the arguments of shell tasks. | none |
| `enableShellTasksArgsSanitizingAudit` | Report what sanitizing would change, without changing it. | none |
| `enforceJobAuthScope` | Reduce the access scope of non-release pipelines to the current project. | `enforce_job_scope` |
| `enforceJobAuthScopeForForks` | Enforce the job authorization scope for builds of forked repositories. | none |
| `enforceJobAuthScopeForReleases` | Reduce the access scope of release pipelines to the current project. | `enforce_job_scope_for_release` |
| `enforceNoAccessToSecretsFromForks` | Withhold secrets from builds of forked repositories. | none |
| `enforceReferencedRepoScopedToken` | Limit each pipeline's access to the repositories it names. | `enforce_referenced_repo_scoped_token` |
| `enforceSettableVar` | Allow only variables marked settable at queue time to be set when a run is queued. | `enforce_settable_var` |
| `forkProtectionEnabled` | Turn on the protections for building pull requests from forks, project-wide. | none |
| `isCommentRequiredForPullRequest` | Require a comment before a build runs on any pull request. | none |
| `publishPipelineMetadata` | Let pipelines record metadata. | `publish_pipeline_metadata` |
| `requireCommentsForNonTeamMemberAndNonContributors` | Require a comment before a build runs on a pull request from a non-team member who is not a contributor. | none |
| `requireCommentsForNonTeamMembersOnly` | Require a comment before a build runs on a pull request from a non-team member. | none |
| `statusBadgesArePrivate` | Keep anonymous users out of the status badge API. | `status_badges_are_private` |

For each declared project a run sends one `GET` and compares the declared fields with the response. When one differs, an apply sends a single `PATCH` holding only the declared fields that differ and then reads the settings again. A field that still differs on that second read is a failed change, and so is a `PATCH` the service refuses with 400, 409 or 412; the run exits 3 with a message that an organization-level setting may hold the value.

An organization can enforce some of these settings. The warden reports such a setting as the service returns it, so a declared value that the organization overrides shows up as a difference on every run until the organization setting or the policy changes.

## pipelines

A project's `pipelines` section declares its YAML pipelines, which the REST API calls build definitions. The cycle holds the definition and the fields in the table below. What the YAML file says is not the cycle's to write.

```yaml
pipelines:
  api-ci:
    folder: \ci
    repository: api
    branch: main
    yamlPath: /azure-pipelines.yml
```

| Field | Meaning |
|---|---|
| `folder` | The folder the pipeline sits in, such as `\ci`. `\` is the top folder, and `ci`, `\ci` and `\ci\` are the same folder. |
| `repository` | The Azure Repos Git repository of the same project that the pipeline reads, by name. |
| `branch` | The branch the pipeline reads by default, as `main` or `refs/heads/main`. It is compared and sent as `refs/heads/main`. |
| `yamlPath` | The path of the YAML file in the repository. `azure-pipelines.yml` and `/azure-pipelines.yml` are the same path. |
| `previously` | The former name, or `\folder\name`; a rename is one update whose first field is `name`. |

The section is keyed by pipeline name. Two pipelines in different folders can share a name, so a key may also be `\folder\name`, which fixes the folder; a `folder` field that names another folder is then an error. A plain key that matches several pipelines is an error that names one of them with its folder, unless `folder` picks one.

The cycle reads `GET {project}/_apis/build/definitions?includeAllProperties=true`, which returns full definitions, and pages with the continuation token. A pipeline with process type 2 is a YAML pipeline. Any other is a classic pipeline. A classic pipeline the policy names is an error, the run exits 2, and nothing is written to it. A classic pipeline the policy does not name is never deleted, whatever `owned` holds; when `owned` lists `pipeline`, the plan says so in a warning. Drafts of a definition are left out.

A declared pipeline that does not exist is created with `POST {project}/_apis/build/definitions` and `{ name, path, type: "build", quality: "definition", process: { type: 2, yamlFilename }, repository: { id, name, type: "TfsGit", defaultBranch } }`, the repository's id looked up by name. Creating one needs `repository` and `yamlPath`, and a declared pipeline without them that does not exist is an error. The create sends no queue, since a YAML pipeline names its pool in its file.

An update reads the whole definition with `GET .../{id}`, changes the declared fields that differ, and sends it back with `PUT .../{id}`, carrying the revision it read, as the reference asks. Everything else in the definition, such as its triggers and variables, goes back as it was read. A rename and a move to another folder are such an update. Both keep the definition's id, and build validation policies and pipeline permissions hold that id, so neither needs a change after a rename.

With `pipeline` in the organization's `owned` list, a YAML pipeline the policy leaves out is removed with `DELETE .../{id}`, and its builds go with it.

The cycle runs after `repos`, so a repository created in the same apply is there when a pipeline on it is created, and before `branch-policies` and `pipeline-permissions`, which turn pipeline names into definition ids. In a dry run, those two cycles read a pipeline this cycle is about to rename under its current name, and one it is about to create gives a warning in place of an error. An apply finds it, so a policy that declares a new pipeline together with a build validation policy and a permission for it converges in one apply.

A project that the same run renames or creates is read the way the `repos` cycle reads it.

In Terraform the same definition is an `azuredevops_build_definition`, whose `repository` block takes `repo_type`, `repo_id`, `branch_name` and `yml_path`.

## branch-policies and repo-policies

A project's `branchPolicies` and `repoPolicies` lists hold configurations that cover every repository in the project, and the same lists under one entry of `repos` hold configurations for that repository alone. `branch-policies` handles the seven branch policy types and `repo-policies` the four repository policy types; the Fields table below lists both sets.

The configurations list pages by continuation token. Policy type ids come from `GET {project}/_apis/policy/types`, read once per project per run by whichever of the two cycles asks first.

### The key

A policy configuration has no name, and the warden keeps no state, so each declared entry is matched to a live configuration by a natural key.

| Type | Base key | Discriminators |
|---|---|---|
| minimum reviewers, comment resolution, work item linking, merge strategy | type, scope | none |
| each repository policy | type, repository or project | none |
| build validation | type, scope, pipeline | path filters |
| status check | type, scope, `genre/name` (a null genre counts as empty) | path filters |
| required reviewers | type, scope | path filters, then the sorted reviewer set |

The scope part starts with the repository id or `*` for the whole project. Then come `refName` taken exactly, since branch names are case sensitive, and `matchKind` in lower case. The default-branch form has no repository and no `refName` in the key, and a repository policy's scope has no `refName` either. Path filters stay an ordered list. Filters apply left to right and a `!` entry excludes what came before, so they are compared in order and never sorted. Pipelines and reviewers are named in the policy and resolved to ids before matching, while a build policy's `displayName` and a reviewer policy's `message` are ordinary fields.

One declared entry and one live configuration on a base key match, and any other difference between them, path filters and reviewers included, is an update. When either side holds more than one entry on a base key, the group is split on the discriminators in order, and entries still tied are duplicates. So any edit to the only reviewer policy on a branch is an update. Changing the paths of one policy inside a group of several is a delete and a create, and without `owned` the old configuration stays and keeps enforcing; the plan warns about it. When a match needed a discriminator and leads to an update, the plan names the discriminator it used.

Two declared entries in one list with the same full key stop the load with exit code 2, naming both. Two live configurations with the same full key, such as two minimum reviewers policies on one scope, are an ambiguity: neither is written or deleted, and the plan names the key and both ids.

The plan, the graph node and the `--plan-json` address all name a configuration by one string, built from the policy file alone with no id in it:

```text
<repo or *>/<type>:<branch>[:<pipeline> | :<genre>/<name>][:paths=<p1>;<p2>][:reviewers=<r1>;<r2>]
```

In that string `<branch>` is the `refName` for `exact`, the `refName` followed by `*` for `prefix` (a Git ref name cannot hold `*`), and `<default>` for the default branch. A repository policy's key is `<repo or *>/<type>`. The discriminators appear only where several entries of one list share a base key, so a lone policy on a branch keeps its short key, and an edit to its paths or reviewers updates the same node. Some examples are `*/minimum-reviewers:refs/heads/main`, `api/build-validation:refs/heads/main:api-ci`, `*/required-reviewers:refs/heads/main:paths=/src/*` and `api/maximum-file-size`. The graph node is `policy/<org>/<project>/<key>`.

### What is left alone

| Live configuration | What the cycle does |
|---|---|
| More than one scope entry | Never matched, written or deleted, even when `owned` lists its type. The plan reports it by id in a warning, so it can be split by hand into one configuration per scope. |
| `isDeleted` set | Ignored. |
| `isEnterpriseManaged` set | Matched, never written or deleted. When the policy declares its key and a field differs, the plan says why nothing is sent. |
| On a repository that does not declare the section, or project-wide in a project that does not declare it | Outside the cycle: not matched, not counted and not deleted. |

### Fields

Every entry takes `type`, `isEnabled` and `isBlocking`. A branch policy also takes `refName`, where `main` is sent as `refs/heads/main` and a name starting with `refs/` is kept, and `matchKind`. That is `exact` (the default), `prefix`, or `defaultBranch` with no `refName`, which is allowed on the project only. The service refuses a branch scope that lacks the `refName` property (`TF402457`), so a default-branch scope is sent with `refName: null` and reads back as `DefaultBranch` with a null `refName`. `matchKind` goes out in lower case, as the reference's samples send it, and the service's `Exact` matches a declared `exact`. A create sends `isEnabled` and `isBlocking` as true when the policy leaves them out; otherwise both are compared only when declared, like any other field.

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

The load refuses with exit code 2 a field that belongs to another type, an entry without `type`, a `build-validation` without `pipeline`, a `required-reviewers` without `reviewers` and a `status-check` without `statusName`. Settings keys are read without regard to case, since the reference's samples spell some two ways (`maximumGitBlobSizeInBytes` and `MaximumGitBlobSizeInBytes`), and an update keeps the spelling the service returned. The service stores only the merge types a `merge-strategy` allows, so a field declared `false` matches one the service left out.

### Names and ids

Each type is found in `policy/types` by its display name:

| Type | Display name |
|---|---|
| `minimum-reviewers` | Minimum number of reviewers, or Minimum approval count as the reference's samples call it |
| `build-validation` | Build |
| `required-reviewers` | Required reviewers |
| `comment-resolution` | Comment requirements |
| `work-item-linking` | Work item linking |
| `merge-strategy` | Require a merge strategy |
| `status-check` | Status |
| `case-enforcement` | Git repository settings |
| `maximum-file-size` | File size restriction |
| `path-length` | Path Length restriction |
| `reserved-names` | Reserved names restriction |

A declared type that the project's `policy/types` does not list is an error naming the type, and the other entries still reconcile.

A pipeline is looked up in `GET {project}/_apis/build/definitions` by name without regard to case, or by folder and name (`\folder\name`) when two pipelines share a name. A pipeline that the project's `pipelines` section is about to create or rename is read as the `pipelines` section describes ([pipelines](#pipelines)). Reviewers are looked up with `GET _apis/identities?searchFilter=General` on the `vssps` host. A reviewer matches on display name, account or mail address, and a group also matches on its name without the `[scope]\` prefix. Reviewers on a live configuration that the policy does not name are shown by the display names that a single `GET _apis/identities?identityIds=...` returns. A repository is found in the project's repository list. One declared under `repos` that does not exist yet is read as having no configurations, since the `repos` cycle runs first and creates it in an apply.

A name that matches nothing, or a pipeline or reviewer name that matches several, is an error naming it. The entry drops out of the plan and no configuration of its type in its list is deleted, while the other entries still reconcile and the run exits 2.

### Writes

A create sends `POST` with `isEnabled`, `isBlocking`, `type: { id }` and `settings` holding the declared settings and one scope entry. An update sends `PUT` of the whole configuration: the settings as they were read, with the changed fields set and the scope unchanged. A delete is a `DELETE` by id, sent only when the organization's `owned` lists the cycle's type, and those deletes count toward the removal cap against the type's live count within the cycle's reach.

## agent-pools and agent-queues

Agent pools belong to the organization and queues belong to a project, so the area is split in two: `agent-pools` runs per organization and `agent-queues` per declared project. The pool half runs first, which means a pool created in an apply exists by the time a queue is added on it.

### agent-pools

An organization's `agentPools` section is keyed by pool name. The cycle reads pools with `poolType=automation` (the reference documents no paging for the list).

| Field | Meaning |
|---|---|
| `autoProvision` | Whether the service puts a queue on this pool in every project. |
| `autoUpdate` | Whether the agents of the pool update themselves. |
| `create` | When true, a declared pool that does not exist is created with the declared fields. |

A declared pool that does not exist is an error naming it, unless it sets `create: true`. A pool the service hosts (`isHosted`, such as `Azure Pipelines`) is never written. Naming one is fine, but declaring `autoProvision` or `autoUpdate` on it stops the run with exit code 2. The cycle never deletes a pool, and a pool the policy does not name is in no change, whatever `owned` holds. Deployment pools are a different object and are not read.

Managed DevOps Pools are Azure Resource Manager resources (`Microsoft.DevOpsInfrastructure/pools`) and fall outside this cycle, which holds only the Azure DevOps side.

The Terraform resource `azuredevops_agent_pool` has `name`, `auto_provision` and `auto_update`.

### agent-queues

A project's `agentQueues` section is keyed by the name of the pool the project has a queue on. A queue is named after its pool and has no field of its own, so listing the pool is the declaration. The queue list documents no paging, and a queue has no update call. The cycle also reads the organization's pools to learn which have `autoProvision`.

A missing queue is added with `POST ...?authorizePipelines=false` and `{ name, pool: { id } }`, so adding a queue never opens it to every pipeline. A queue on a pool that does not exist yet is planned with a warning. In an apply that add fails, naming the pool, when `agent-pools` has not created it.

A live queue the policy does not name is deleted only when the organization's `owned` lists `agent-queue`. Two kinds of queue are never deleted: the queue of a hosted pool, and the queue of a pool with `autoProvision`, which the service puts in every project. A project that omits such a queue shows no drift, and the plan says why:

```text
project:acme/Platform agent-queues: warning: queue build is provisioned by pool build (autoProvision) and is not removed
```

`azuredevops_agent_queue` is the provider's resource for a project's queue on a pool.

## service-connections

A project's `serviceConnections` section is keyed by connection name. The cycle lists a project's connections with `includeFailed`, so a connection that is not ready is not taken for a missing one. Every write goes to an organization-level route, as the `7.1` reference gives them. A `PATCH .../{id}` with a list of project references shares the connection into more projects. A `DELETE ...?projectIds=` takes it out of the listed ones.

| Field | Meaning |
|---|---|
| `type`, `url`, `description` | As the API names them. The service keeps the description on each project reference, so every write sends it there. |
| `authorization.scheme`, `authorization.parameters` | The scheme and its non-secret parameters. |
| `data` | The type-specific settings, such as `subscriptionId`. |
| `secretParameters` | The names of the authorization parameters that hold a secret, read from the environment only when the connection is created. |
| `sharedWith` | The other projects the connection is shared into, by project name. The declaring project always holds it, so listing that project changes nothing. |
| `previously` | The former name; a rename is one update whose first field is `name`. |

A connection with `authorization.scheme: WorkloadIdentityFederation` holds no secret, so the warden reconciles all of it, the create included. A connection that uses a secret reconciles everything except the secret. The API returns a secret as null, the warden never diffs a field the API returns as null, and so whether the secret exists is whether the connection exists.

Creating a connection that has `secretParameters` reads each secret from the environment before the first request. With one entry the variable is `AZDO_SECRET_<NAME>`, with `<NAME>` the connection name in upper case and every character that is not a letter or digit replaced by an underscore (`registry-pull` reads `AZDO_SECRET_REGISTRY_PULL`). With several entries each variable adds the parameter, as in `AZDO_SECRET_<NAME>_<PARAMETER>`. A missing or empty variable fails the change with a message that names it, nothing is created, and a dry run warns about the same case. An update never sends a secret. It repeats the parameters as the API returned them, secrets as null, with the declared non-secret changes. Rotating a secret happens outside the warden, in Azure DevOps, or by deleting the connection and letting a run create it again.

Sharing into a project sends one `PATCH` with a project reference, and removing a project from `sharedWith` sends one `DELETE` with that project's id in `projectIds`. A connection the policy does not name is removed from the declaring project only when the organization's `owned` lists `service-connection`, and removing the last project reference deletes the connection. A delete sends `projectIds` and never `deep`, so a service principal in Microsoft Entra that the connection may have created stays. Declare a connection in the project that owns it and share it with `sharedWith`, because a project that receives a share and also declares the connection manages the same object from two places.

The issuer, issuer type and subject of a federated connection's credential (`workloadIdentityFederationIssuer`, `workloadIdentityFederationIssuerType` and `workloadIdentityFederationSubject`) are assigned by the service and returned in `authorization.parameters`. The cycle never compares them and never sends a declared value: a create leaves them out, and an update repeats them as the API returned them. `dump` does not write them.

The cycle reports these and writes none of them. A connection with `isReady` false gives a warning that names it and its `operationStatus`; a service connection has no `isDisabled` field. A federated connection whose live issuer is on `vstoken.dev.azure.com` gives a warning, since that issuer retires on 2027-07-01. A policy that declares one of the three federation parameters gets a warning that it is ignored. A rename of a federated connection whose subject is `sc://<organization>/<project>/<connection>` and whose `data.creationMode` is not `Automatic` gives a warning with the old and the new subject, because the federated credential in Microsoft Entra ID has to change with it.

A create that fails with an error that echoes a secret read from `AZDO_SECRET_...` has the value replaced with `[redacted]` before the error is printed, as for a variable group.

The Terraform provider has one `azuredevops_serviceendpoint_<type>` resource per endpoint type, whose arguments are this cycle's `type`, `url`, `description`, authorization settings and `data`.

## variable-groups

A project's `variableGroups` section is keyed by group name. Reads go to the project, and writes go to the organization, following the routes of the `7.1` reference. The list pages by `continuationToken`.

| Field | Meaning |
|---|---|
| `description` | Compared and written in full. The service keeps it on each project reference, so every write sends it there. |
| `variables` | A map of variable name to `value`, `secret`, `isReadOnly` and `rotate`. Declaring `variables` manages the group's variables; leaving it out leaves every variable alone. |
| `sharedWith` | The other projects the group is shared with, by name, kept in `variableGroupProjectReferences`. The declaring project always holds it. The list returns those references as null, so a group that declares `sharedWith` is read again by id. |
| `previously` | The former name; a rename is one update whose first field is `name`. |

A variable has the type `variable` and the key `<group>/<variable>`.

The API never returns a secret variable's value; it comes back as `{ "value": null, "isSecret": true }`. A secret variable is therefore reconciled by presence and by its non-secret settings, `secret` itself and `isReadOnly`. Declare it with `secret: true` and no value, since a policy that gives a secret a value is refused.

A secret is written in three cases only. It is created, a plain variable is declared secret, or `rotate: true` is declared on it. The value comes from `AZDO_SECRET_<GROUP>_<NAME>` in the environment. Group and variable are upper-cased there, with an underscore for any character that is not a letter or digit, so variable `api-key` in group `app` reads `AZDO_SECRET_APP_API_KEY`. When that variable is unset or empty the change fails and says which one; a group create checks this before its first request, so nothing is half made. `rotate` is planned as an update on every run while it is declared, so remove it once the new value is in place.

Secret values never appear in what the warden prints or writes, the `--plan-json` part included, and an error from the service that echoes one is redacted. When the live variable is secret and the policy declares it plain (or the other way round) the plan shows `secret: true -> false` or its reverse and no value. A variable that stops being secret needs a `value` in the policy.

An update is a `PUT` of the whole group, and a variable left out of the body is removed. Each write therefore reads the group again and sends every variable back as the API returned it, a secret with its null value, which the service keeps. Only what the entry names changes. An undeclared live variable survives the update whether or not it is secret.

A live variable the policy does not declare is removed only when the organization's `owned` lists `variable`, and only in a group that declares `variables`. With `variable-group` in `owned`, an undeclared group is taken out of the declaring project. The delete carries this project's id in `projectIds`, which leaves the group in any other project it is shared with. A group is created with its variables in one `POST`, because the service does not accept a group with none, so a policy group with no variables cannot be created.

A group whose live `type` is not `Vsts` (one linked to Azure Key Vault, for example) gives the warning `variable group 'name' has type ...`. The cycle never writes or deletes such a group or its variables, even when `owned` lists the types and the policy declares it. The `7.1` reference defines `type` as a free string and `providerData` as an empty object, so the shape of a linked group is not documented, and the warden does not guess at it.

In Terraform, `azuredevops_variable_group` holds a group with its variables, and `azuredevops_variable_group_variable` holds one variable.

## environments

A project's `environments` section is keyed by environment name. Environments are generally available at `7.1`. Checks use `{project}/_apis/pipelines/checks/configurations`, which the `7.1` reference offers only as `7.1-preview.1`, so the checks half of this cycle runs on a preview API.

| Field | Meaning |
|---|---|
| `description` | The environment's description. A declared environment that does not exist is created, with its description when given. There is no `create` field and no rename. |
| `checks` | The checks on the environment. Declaring `checks` makes the environment's checks the warden's to reconcile, and an environment without `checks` has its checks neither read nor written. |

`checks` holds up to three kinds of check:

| Check | Fields |
|---|---|
| `approval` | `approvers` (users or groups by name), `minRequiredApprovers`, `instructions`, `executionOrder` (`anyOrder` or `inSequence`) and `timeout` |
| `businessHours` | `businessDays` (a list of day names), `timeZone`, `startTime` and `endTime`, each reconciled on its own, with optional `timeout` and `retryInterval` |
| `tasks` | a list of Task Checks given in full: `displayName`, `definitionRef` (`id`, `name`, `version`), `inputs`, `retryInterval` and `timeout` |

Each approver is looked up with `GET _apis/identities?searchFilter=General&filterValue=<name>` and must equal one identity's display name, account name or mail address, without regard to case; for a group the name may leave out the `[scope]\` prefix. If a name finds no identity or finds several, the run reports it by name and writes nothing for that project. Approvers are compared as a set of names. Settings the policy does not declare, such as `blockedApprovers`, are carried over unchanged on an update.

A business hours check is written as a Task Check whose definition is `evaluateBusinessHours`, as the reference's sample does. The `tasks` list is how a check the reference does not document is declared, such as branch control, exclusive lock or required template. Two entries with one `displayName` (compared without regard to case) on an environment are refused at load with exit code 2.

The reference documents two check types by id, Approval (`8c6f20a7-a545-4486-9777-f762fafe0d4d`) and Task Check (`fe1de3ee-a436-41b4-bb20-f6eb4cb879a7`), and one task check definition, business hours. Only approval and business hours have a shape of their own in the policy; every other check the portal offers goes under `tasks`.

A check has no name in the API, so the cycle keys it by what identifies it, and the plan prints the key after the environment: `prod/approval`, `prod/business-hours` and `prod/task:<displayName>`. An environment has one approval and one business hours check. If the service lists several of one kind, the one with the lowest id is managed and the run warns about the rest.

Checks are listed with `resourceType=environment`, `resourceId=<id>` and `$expand=settings`, and the diff covers each declared field of `settings` and `timeout`. The reference describes `timeout` as "Timeout in minutes for the check", and the cycle sends the number as given; the reference's samples use `43200`, which is 30 days.

A live check that the policy does not model appears as a warning and is never changed or deleted. That covers a check of another type, and a Task Check whose `displayName` is not declared under `tasks` and is not a business hours check:

```text
project:acme/Platform environments: warning: environment prod: task check 'Exclusive lock' is not declared under checks.tasks and is left as it is
```

Undeclared environments are deleted when `owned` lists `environment`, and not otherwise. On an environment that declares `checks`, a live approval or business hours check that the policy does not declare is deleted only when `owned` lists `environment-check`. The removal cap counts `environment-check` against the managed checks on the declared environments that declare `checks`.

The provider's `azuredevops_environment` has `name` and `description`. Its `azuredevops_check_approval` takes approvers, `minimum_required_approvers`, `instructions`, `requester_can_approve` and `timeout`, and the warden does not write `requester_can_approve`. Its `azuredevops_check_business_hours` takes the days, the two times, the time zone and `timeout`. Branch control, exclusive lock and required template are `azuredevops_check_branch_control`, `azuredevops_check_exclusive_lock` and `azuredevops_check_required_template`, which the warden declares under `tasks`.

## pipeline-permissions

This cycle reads the `pipelines` field of five kinds of resource, listed in the table at the end of this section. Its endpoint, `{project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}`, exists in the `7.1` reference only as `7.1-preview.1`. It runs after the cycles that create the resources it addresses.

The permission is declared on the resource it protects:

```yaml
serviceConnections:
  azure-prod:
    pipelines: [deploy-api]   # only these pipelines
environments:
  prod:
    pipelines: all            # open access
```

| Value | Effect |
|---|---|
| `all` | Every pipeline may use the resource (`allPipelines.authorized` true). |
| a list of names | `allPipelines.authorized` is set to false and exactly the named pipelines are authorized. A live pipeline the list leaves out is de-authorized in the same `PATCH`, and an empty list de-authorizes all of them. A resource open to all pipelines while the policy lists names gets a plan line for `allPipelines: true -> false` and the warning `open access is being closed`. |
| absent | The resource's permissions are neither read nor written. |

The plan keys an entry `<kind>/<name>` with `resourceType` `pipeline-permission`, as in `service-connection/azure-prod`, `environment/prod`, `variable-group/app-settings`, `agent-queue/build` and `repository/api`. Its fields are `allPipelines` and `pipelines`, the names of the pipelines authorized one by one. The cycle only updates a permission and deletes nothing, so `owned: [pipeline-permission]` has no effect.

Resources are looked up by name with the same reads their own cycles make. Pipelines are matched in the build definitions list the way the branch policy cycle matches them. When a pipeline name is unknown or ambiguous, that one resource is left out of the plan with an error and the run exits 2, while the rest still reconcile. A pipeline that the project's `pipelines` section declares and has yet to create gives a warning instead, and the apply authorizes it once the `pipelines` cycle has created it. In a dry run a resource that its own cycle has yet to create gives a warning, and the apply picks it up.

The `resourceType` values the cycle sends, and where each was confirmed:

| `resourceType` | Resource | Resource id | Confirmed by |
|---|---|---|---|
| `endpoint` | service connection | the endpoint's id | Terraform provider documentation for `azuredevops_pipeline_authorization` (`type` accepts `endpoint`) and its source, which validates `type` against `endpoint`, `queue`, `variablegroup`, `environment` and `repository` |
| `environment` | environment | the environment's number | the same documentation and source |
| `variablegroup` | variable group | the group's number | the same documentation and source |
| `queue` | agent queue | the queue's number (not the pool's) | the 7.1 reference, whose sample response has `"type": "queue"`, and the same Terraform documentation and source |
| `repository` | Git repository | `{projectId}.{repositoryId}` | the same Terraform documentation and source, which builds the id as the project id, a dot and the repository id |

The `7.1` reference types `resourceType` as a plain string and shows only `queue` in its samples, so the other four values rest on the Terraform provider. Secure files are not in the table, because neither the reference's samples nor the provider's accepted values name them, and a policy has no `pipelines` field on a secure file.

The Terraform resource `azuredevops_pipeline_authorization` takes the resource's `type` and id, and a `pipeline_id` for one pipeline or none for all pipelines. Its documentation notes that "All Pipeline Authorization" wins over a per-pipeline authorization, which is why this cycle turns `allPipelines` off when the policy lists pipelines.

## Not held

Some of the strongest controls in Azure DevOps have no documented REST API, or only a preview one, so no cycle reads or writes them, and a clean `reconcile` says nothing about them. `azure-devops-warden report` lists every row below with the page to check it on ([CLI.md](CLI.md)).

The table is not everything the warden leaves alone. These have REST APIs, and no cycle above holds them either:

- Git security permissions and group membership
- role assignments on service connections, environments, variable groups and agent pools
- checks on resources other than environments
- secure files
- audit streams
- extensions

The report names them in one sentence below its table rather than as rows.

| Setting | Where to check it | Why the warden does not hold it |
|---|---|---|
| Third-party application access via OAuth | Organization settings > Policies > Application connection policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/change-application-access-policies) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| SSH authentication | Organization settings > Policies > Application connection policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/change-application-access-policies) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Log audit events | Organization settings > Policies > Security policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/audit/azure-devops-auditing) | The switch that turns audit logging on sits on the organization Policies page, which has no documented REST API. |
| Restrict personal access token creation | Organization settings > Policies > Security policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/manage-pats-with-policies-for-administrators) | The organization Policies page has no documented REST API, so the restriction can be neither read nor written. |
| External guest access | Organization settings > Policies > User policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/add-external-user) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Request access | Organization settings > Policies > User policies; [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/disable-request-access-policy) | The organization Policies page has no documented REST API, so the policy can be neither read nor written. |
| Tenant personal access token policies (global PAT creation, full-scoped PATs, maximum lifespan, glob PATs) | Organization settings > Microsoft Entra > Tenant policies (set by a tenant administrator); [documentation](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/manage-pats-with-policies-for-administrators) | These policies belong to the Microsoft Entra tenant and have no documented REST API in Azure DevOps. |
| Advanced Security enablement for the organization | Organization settings > Repositories > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | The REST API for Advanced Security enablement at the organization level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it. |
| Advanced Security enablement for a project | Project settings > Repos > Repositories > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | The REST API for Advanced Security enablement at the project level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it. |
| Advanced Security enablement for a repository | Project settings > Repos > Repositories > the repository > Settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/security/configure-github-advanced-security-features) | The REST API for Advanced Security enablement at the repository level is a 7.2 preview on advsec.dev.azure.com, and no cycle holds it. |
| Copilot code review enablement | Organization settings > Repos > Repositories, then the project and repository settings; [documentation](https://learn.microsoft.com/en-us/azure/devops/repos/git/copilot-code-reviews) | The organization, project and repository switches for Copilot code review have no documented REST API. |
| Artifacts public-registry protection (externally sourced versions from upstream sources) | Artifacts > the feed > Feed settings > Upstream sources; [documentation](https://learn.microsoft.com/en-us/azure/devops/artifacts/concepts/upstream-behavior) | The protection that blocks externally sourced versions of a package has no documented REST API. |
