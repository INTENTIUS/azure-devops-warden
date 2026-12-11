# Cycles

A cycle reconciles one section of the policy in one kind of scope. `reconcile` runs the cycles in the order of the table below, each once per scope that declares its section. To run a subset, give their names to `--cycles`, described in [CLI.md](CLI.md).

The rules below are what every cycle follows.

## The table

| Cycle | Scope | Verb | API area | API status | `owned` names it deletes | Terraform provider resources |
|---|---|---|---|---|---|---|
| `projects` | org | `org-unit` | `projects`, `operations` | GA | none | `azuredevops_project` |
| `repos` | project | `org-unit` | `repositories` | GA | none | `azuredevops_git_repository` |
| `pipeline-settings` | project | `policy-guardrail` | `buildGeneralSettings` | GA | none | `azuredevops_project_pipeline_settings` |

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
