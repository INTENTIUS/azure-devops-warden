# Policy

The policy is the one file you write. It declares the state azure-devops-warden keeps for each Azure DevOps organization and for the projects in it, and the flags, the token and the cycles all serve it.

Two artifacts describe the policy and agree field for field: the `GovernanceConfig` type exported from the package root and the JSON Schema at `schemas/governance.schema.json`. This page walks through the same fields.

## File formats

The same policy can be written as YAML, JSON or TypeScript. With no `--config` flag the warden reads `governance.yml` from the working directory, or `governance.ts` when there is no `governance.yml`. A JSON policy is read when `--config` names a file ending in `.json`. When neither default file exists and no `--config` is given, the run stops with exit code 2:

```text
no --config given and no governance.yml or governance.ts in the working directory
```

### YAML and JSON

```yaml
orgs:
  acme:
    owned: [branch-policy]
    projects:
      Platform:
        previously: OldName
        repos:
          api:
            previously: old-api
            defaultBranch: main
      Payments: {}
```

The JSON form is the same object. An empty file, or one holding only comments, is an empty policy.

### TypeScript

A `.ts` policy has the policy as its default export. Typing it with `satisfies GovernanceConfig` gives completion in an editor and a compile error on a misspelt key or an unknown `owned` name:

```ts
import type { GovernanceConfig } from "@intentius/azure-devops-warden";

const renamed = (previously: string) => ({ previously, defaultBranch: "main" });

export default {
  orgs: {
    acme: {
      owned: ["branch-policy"],
      projects: {
        Platform: {
          previously: "OldName",
          repos: { api: renamed("old-api"), web: renamed("old-web") },
        },
        Payments: {},
      },
    },
  },
} satisfies GovernanceConfig;
```

`--config-mode` decides how the file is read:

| Mode | What happens |
|---|---|
| `fold` (the default) | `@intentius/tsad-reference` reduces the file to its value without running it. Object literals, constants, imports of sibling `.ts` files and small helper functions such as `renamed` above all fold. A file that reads the environment, the clock, the network or anything else outside itself is refused with exit code 2, and the message names the rule and the line. |
| `run` | The file is imported and its default export is the policy, whatever the code does to produce it. |
| `check` | The file is folded and run, and the two values are compared. When they differ the run stops with exit code 2. |

A folded policy also records where each field came from. When a field drifts, its plan line names the place to edit. For a value written directly that is the policy line. For a value a helper produced it is the argument of the call or the line inside the helper. A YAML or JSON policy has no such record, and neither has a `.ts` policy read in `run` mode.

A property set to `undefined` is treated as absent, the way JSON leaves it.

## How a policy is read

Names are the keys. An organization is keyed by its name under `orgs`, a project by its name under `projects`, and so on down to the named objects in each section. The API addresses most objects by id, and the warden looks the ids up from the names, so a policy reads the way the portal does.

Every field at every level is optional, and the policy `{}` is valid. A field you leave out is not managed: the warden never compares it with the live value and never writes it. Declaring one field of a section manages that field and nothing else in the section.

An unknown field, a value of the wrong type or an unknown name in `owned` stops the run with exit code 2 before any request is sent. The message gives the field's path, such as `orgs.acme.projects.Platform.extra: unknown field` or `orgs.acme.owned[1]: unknown name`. A name that is not a plain identifier is quoted in the path, as in `orgs["my-org"].projects["My App"]`.

The warden runs each cycle once per scope. Each organization under `orgs` is a scope `org:{org}`, and each project under its `projects` is a scope `project:{org}/{project}`. The policy above resolves to `org:acme`, `project:acme/Platform` and `project:acme/Payments`. Only declared projects become scopes, and the warden never lists the organization's projects to take charge of one the policy does not name.

## A larger policy

Most sections appear together in the following policy for one project, and the sections after it give every field.

```yaml
orgs:
  acme:
    owned: [branch-policy, variable]
    agentPools:
      build: { autoUpdate: true }
    projects:
      Platform:
        description: Shared services
        pipelineSettings:
          enforceJobAuthScope: true
          forkProtectionEnabled: true
        branchPolicies:
          - { type: minimum-reviewers, refName: main, minimumApproverCount: 2 }
          - { type: comment-resolution, matchKind: defaultBranch }
        repoPolicies:
          - { type: maximum-file-size, maximumGitBlobSizeInBytes: 10485760 }
        repos:
          api:
            defaultBranch: main
            pipelines: [build-api]
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: api-ci, pathFilters: [/src/*, "!/src/gen/*"] }
        agentQueues:
          build: { pipelines: [build-api] }
        serviceConnections:
          azure-prod:
            type: azurerm
            url: https://management.azure.com/
            authorization:
              scheme: WorkloadIdentityFederation
              parameters:
                tenantid: 1272a66f-e2e8-4e88-ab43-487409186c3f
                serviceprincipalid: 5d6a1c4a-0000-4000-8000-000000000000
            data:
              environment: AzureCloud
              scopeLevel: Subscription
              creationMode: Manual
              subscriptionId: 00000000-0000-4000-8000-000000000001
              subscriptionName: Production
            pipelines: [deploy-api]
        environments:
          prod:
            description: Production
            checks:
              approval: { approvers: [Release Approvers], minRequiredApprovers: 1 }
        variableGroups:
          app:
            description: Settings the app pipelines read
            variables:
              LOG_LEVEL: { value: info }
              API_KEY: { secret: true }
```

[CYCLES.md](CYCLES.md) says what each cycle reads, writes and deletes for these fields.

## Organization

The top level of a policy is `orgs`, which maps an organization name to the settings in this table.

| Field | Type | Meaning |
|---|---|---|
| `owned` | list of names | The delete opt-in for the organization. See `owned` below. |
| `agentPools` | map of pool name to pool | The organization's agent pools, for the `agent-pools` cycle. |
| `projects` | map of project name to project | The projects the warden manages. |

An organization is named as in its URL, so `acme` stands for `https://dev.azure.com/acme`, and `--org` picks which of the policy's organizations a run reconciles.

An agent pool under `agentPools` is keyed by its name as the organization's Agent pools page shows it, and it takes the fields below.

| Field | Type | Meaning |
|---|---|---|
| `create` | boolean | True creates the pool when it does not exist. Otherwise a missing declared pool is an error. |
| `autoProvision` | boolean | Whether a queue on the pool is provisioned in every project. |
| `autoUpdate` | boolean | Whether the pool's agents update themselves. |

A pool the service hosts, such as `Azure Pipelines`, takes no field. Naming it is allowed, and naming it under a project's `agentQueues` is how a project declares its queue on it.

## Project

A project is keyed by its name under the organization's `projects`, and it holds these fields and sections.

| Field | Type | Meaning |
|---|---|---|
| `previously` | string | The project's former name. See `previously` below. |
| `description` | string | The project's description. |
| `create` | boolean | True creates the project when it does not exist, with Git version control and the Scrum process. Otherwise a missing declared project is an error. The policy has no field for the process; change it in the portal after the create. |
| `pipelineSettings` | object | The project's pipeline settings. |
| `branchPolicies` | list | Branch policies that cover every repository in the project. |
| `repoPolicies` | list | Repository policies that cover every repository in the project. |
| `repos` | map of repository name to repository | The project's Git repositories. |
| `agentQueues` | map of pool name to queue | The pools this project has a queue on. |
| `serviceConnections` | map of connection name to connection | The project's service connections. |
| `environments` | map of environment name to environment | The project's pipeline environments. |
| `variableGroups` | map of group name to group | The project's variable groups. |
| `pipelines` | map of pipeline name to pipeline | The project's YAML pipelines. |

A repository is keyed by its name under the project's `repos` and takes these fields.

| Field | Type | Meaning |
|---|---|---|
| `previously` | string | The repository's former name. |
| `defaultBranch` | string | The default branch, as `main` or `refs/heads/main`. It is sent as `refs/heads/main`. The branch must exist in the repository, or the repository is created with `initialize`. |
| `initialize` | boolean | True makes the warden commit once to `defaultBranch` when it creates the repository, so the branch exists and the default branch is set in the same apply. It needs `defaultBranch`, and a policy that declares one without the other is refused at load. A repository that exists is never written to. Without it, a new repository with `defaultBranch` is created and the plan warns that the branch must be pushed first. |
| `archived` | boolean | True disables the repository (`isDisabled` in the API). It stays, and no one can read or push to it. |
| `branchPolicies` | list | Branch policies on this repository alone. |
| `repoPolicies` | list | Repository policies on this repository alone. |
| `pipelines` | `all` or list of names | Which pipelines may use the repository. See `pipelines` below. |

The project's `pipelineSettings` section holds up to 19 optional booleans, named as the build general settings API names them: `auditEnforceSettableVar`, `buildsEnabledForForks`, `disableClassicBuildPipelineCreation`, `disableClassicPipelineCreation`, `disableClassicReleasePipelineCreation`, `enableShellTasksArgsSanitizing`, `enableShellTasksArgsSanitizingAudit`, `enforceJobAuthScope`, `enforceJobAuthScopeForForks`, `enforceJobAuthScopeForReleases`, `enforceNoAccessToSecretsFromForks`, `enforceReferencedRepoScopedToken`, `enforceSettableVar`, `forkProtectionEnabled`, `isCommentRequiredForPullRequest`, `publishPipelineMetadata`, `requireCommentsForNonTeamMemberAndNonContributors`, `requireCommentsForNonTeamMembersOnly`, `statusBadgesArePrivate`. Declaring one manages it and leaves the others as they are. The pipeline-settings table in [CYCLES.md](CYCLES.md) says what each one does.

The project's `agentQueues` section is keyed by the name of a pool. A queue is named after its pool, so listing the pool is the declaration, and the value is empty (`{}`) or holds `pipelines`.

### Branch and repository policies

The lists `branchPolicies` and `repoPolicies` sit on a project, where they cover every repository, or on one repository under `repos`. A `branchPolicies` entry names its `type` from the seven branch policy types in the Types column below. An entry takes the common fields and the fields of its type, and a field of another type is refused at load.

| Field | Type | Types | Meaning |
|---|---|---|---|
| `type` | name | all | The policy type. Required. |
| `refName` | string | all | The branch, as `main` or `refs/heads/main`, with its case. For `prefix`, the start of the ref names it covers. Not given for `defaultBranch`. |
| `matchKind` | `exact`, `prefix` or `defaultBranch` | all | `exact` is the default. `defaultBranch` covers the default branch of every repository and is allowed only on the project. |
| `isEnabled` | boolean | all | Whether the policy is on. A create sends true when the policy leaves it out. |
| `isBlocking` | boolean | all | Whether the policy blocks completion of a pull request. A create sends true when the policy leaves it out. |
| `minimumApproverCount` | number | `minimum-reviewers`, `required-reviewers` | How many approvals are needed. |
| `creatorVoteCounts` | boolean | `minimum-reviewers`, `required-reviewers` | Whether the author's own vote counts. |
| `allowDownvotes` | boolean | `minimum-reviewers` | Whether a pull request with a rejection may still complete. |
| `resetOnSourcePush` | boolean | `minimum-reviewers` | Reset all votes when the source branch changes. |
| `resetRejectionsOnSourcePush` | boolean | `minimum-reviewers` | Reset rejections when the source branch changes. |
| `requireVoteOnLastIteration` | boolean | `minimum-reviewers` | Require a vote on the last iteration. |
| `requireVoteOnEachIteration` | boolean | `minimum-reviewers` | Require a vote on each iteration. |
| `blockLastPusherVote` | boolean | `minimum-reviewers` | The last pusher's vote does not count. |
| `pipeline` | string | `build-validation` | The pipeline's name, or `\folder\name` when two pipelines share a name. Required for this type. |
| `displayName` | string | `build-validation` | The name the pull request shows for the check. |
| `queueOnSourceUpdateOnly` | boolean | `build-validation` | A passing build stays valid until the source branch changes. |
| `manualQueueOnly` | boolean | `build-validation` | The build is queued by hand, not on each update. |
| `validDuration` | number | `build-validation` | Minutes a passing build stays valid; 0 means it never expires. |
| `pathFilters` | list of strings | `build-validation`, `required-reviewers`, `status-check` | The path filters, in order. A `!` entry excludes what came before. |
| `reviewers` | list of strings | `required-reviewers` | Users or groups by name, as the portal shows them. Required for this type. |
| `message` | string | `required-reviewers` | The text added to each pull request the policy touches. |
| `allowSquash` | boolean | `merge-strategy` | Allow a squash merge. |
| `allowNoFastForward` | boolean | `merge-strategy` | Allow a merge commit with no fast-forward. |
| `allowRebase` | boolean | `merge-strategy` | Allow a rebase and fast-forward. |
| `allowRebaseMerge` | boolean | `merge-strategy` | Allow a rebase with a merge commit. |
| `statusName` | string | `status-check` | The status name. Required for this type. |
| `statusGenre` | string | `status-check` | The status genre; absent counts as empty. |
| `invalidateOnSourceUpdate` | boolean | `status-check` | Reset the status when the source branch changes. |
| `defaultDisplayName` | string | `status-check` | The name the pull request shows for the check. |

A configuration has no name, so an entry is matched by a key made of its type and scope, plus the pipeline for `build-validation` and the status genre and name for `status-check`. When several entries of one list share that key, their path filters and then their reviewers tell them apart. Two entries in one list with the same key are refused with exit code 2, naming both. [CYCLES.md](CYCLES.md) gives the full key table and the matching rules.

A `repoPolicies` entry names one of the four repository policy types in its `type`. Its key is its type and where it sits, so a list holds each type once.

| Field | Type | Types | Meaning |
|---|---|---|---|
| `type` | name | all | The policy type. Required. |
| `isEnabled` | boolean | all | Whether the policy is on. A create sends true when the policy leaves it out. |
| `isBlocking` | boolean | all | Whether a push that breaks the policy is refused. A create sends true when the policy leaves it out. |
| `enforceConsistentCase` | boolean | `case-enforcement` | Refuse a push that would make two paths differ only in case. |
| `maximumGitBlobSizeInBytes` | number | `maximum-file-size` | The largest file a push may hold, in bytes. |
| `useUncompressedSize` | boolean | `maximum-file-size` | Measure files uncompressed. |
| `maxPathLength` | number | `path-length` | The longest path a push may hold, in characters. |

A project-wide entry stays one configuration and is never copied onto each repository.

### Service connections (`serviceConnections`)

| Field | Type | Meaning |
|---|---|---|
| `previously` | string | The connection's former name. |
| `type` | string | The endpoint type, such as `azurerm`, `github` or `generic`. |
| `url` | string | The endpoint URL. |
| `description` | string | The connection's description. |
| `authorization.scheme` | string | The scheme, such as `WorkloadIdentityFederation`, `ServicePrincipal` or `UsernamePassword`. |
| `authorization.parameters` | map of string to string | The scheme's non-secret parameters, under the API's own names. |
| `data` | map of string to string | The type-specific settings, such as `subscriptionId`. |
| `secretParameters` | list of strings | Names of the authorization parameters a create reads from the environment. |
| `sharedWith` | list of project names | The other projects the connection is shared into. The declaring project always holds it. |
| `pipelines` | `all` or list of names | Which pipelines may use the connection. |

A connection that uses workload identity federation holds no secret, so the policy states all of it and the warden reconciles all of it, the create included. An Azure Resource Manager connection names the identity in `authorization.parameters` and its subscription in `data`. With an identity you created yourself, `data.creationMode` is `Manual`:

```yaml
        serviceConnections:
          azure-prod:
            type: azurerm
            url: https://management.azure.com/
            authorization:
              scheme: WorkloadIdentityFederation
              parameters:
                tenantid: 1272a66f-e2e8-4e88-ab43-487409186c3f
                serviceprincipalid: 5d6a1c4a-0000-4000-8000-000000000000
            data:
              environment: AzureCloud
              scopeLevel: Subscription
              creationMode: Manual
              subscriptionId: 00000000-0000-4000-8000-000000000001
              subscriptionName: Production
```

The service assigns the federated credential's issuer and subject when it creates the connection and returns them as `workloadIdentityFederationIssuer`, `workloadIdentityFederationIssuerType` and `workloadIdentityFederationSubject` in `authorization.parameters`. They change when a connection moves to the Microsoft Entra issuer, so they do not belong in a policy: the warden never compares or sends them, `dump` leaves them out, and a policy that declares one gets a warning saying so. After the create, the identity in Microsoft Entra ID needs a federated credential with that issuer and subject ([SETUP.md](SETUP.md)).

On the Azure DevOps issuer the subject is `sc://<organization>/<project>/<connection>`, so renaming a connection with `previously` changes it. When Azure DevOps did not create the identity (`creationMode` is not `Automatic`), the plan warns with the old and the new subject, and the federated credential in Microsoft Entra ID has to be updated to match. On the Microsoft Entra issuer the subject carries the connection's id and a rename leaves it as it is.

A connection that needs a secret names the parameter in `secretParameters`, and a create reads its value from `AZDO_SECRET_<NAME>`, or from `AZDO_SECRET_<NAME>_<PARAMETER>` when there are several:

```yaml
        serviceConnections:
          registry-pull:
            type: generic
            url: https://registry.example.com
            authorization:
              scheme: UsernamePassword
              parameters: { username: bot }
            secretParameters: [password]
```

Put only non-secret values in `parameters`, since the API returns a secret parameter as null. A parameter whose name ends in `key`, `password`, `secret`, `token` or `certificate`, or that `secretParameters` lists, is refused when the policy loads, with exit code 2 and the name of the `AZDO_SECRET_...` variable to use instead, and its value is never printed. The warden never rewrites the secret of a connection that exists; rotation happens in Azure DevOps.

### Environments (`environments`)

| Field | Type | Meaning |
|---|---|---|
| `description` | string | The environment's description. |
| `checks.approval` | object | The approval check, with the fields below. |
| `checks.businessHours` | object | The business hours check, with the fields below. |
| `checks.tasks` | list | Task checks given in full, with the fields below. |
| `pipelines` | `all` or list of names | Which pipelines may use the environment. |

Declaring `checks` makes the environment's checks the warden's to reconcile. Every `timeout` and `retryInterval` is in minutes.

| Check | Field | Type | Meaning |
|---|---|---|---|
| `approval` | `approvers` | list of strings | Users or groups by name, as the portal shows them. |
| `approval` | `minRequiredApprovers` | number | How many of the approvers must approve. |
| `approval` | `instructions` | string | Text shown to the approvers. |
| `approval` | `executionOrder` | string | `anyOrder` or `inSequence`. |
| `approval` | `timeout` | number | How long the approval waits. |
| `businessHours` | `businessDays` | list of strings | Day names, such as `Monday`. |
| `businessHours` | `timeZone` | string | A time zone name, such as `UTC`. |
| `businessHours` | `startTime`, `endTime` | string | `HH:mm`. |
| `businessHours` | `timeout`, `retryInterval` | number | How long the check waits, and the interval between evaluations. |
| `tasks[]` | `displayName` | string | The check's name and its key on the environment. Two entries with one name are refused. |
| `tasks[]` | `definitionRef` | object | The definition the check runs: `id`, `name` and `version`. |
| `tasks[]` | `inputs` | map of string to string | The definition's inputs, under its own names. |
| `tasks[]` | `timeout`, `retryInterval` | number | How long the check waits, and the interval between evaluations. |

```yaml
        environments:
          prod:
            checks:
              businessHours:
                businessDays: [Monday, Tuesday, Wednesday, Thursday, Friday]
                timeZone: UTC
                startTime: "04:00"
                endTime: "11:00"
              tasks:
                - displayName: Branch control
                  definitionRef: { id: "<id of the definition>", name: "<its name>", version: "<its version>" }
                  inputs: { allowedBranches: refs/heads/main }
```

The values of a `tasks` entry are the ones the organization's own check holds; `dump` writes them out for an environment that has the check.

### Variable groups (`variableGroups`)

| Field | Type | Meaning |
|---|---|---|
| `previously` | string | The group's former name. |
| `description` | string | The group's description. |
| `variables` | map of variable name to variable | Declaring it manages the group's variables. |
| `sharedWith` | list of project names | The other projects the group is shared with. |
| `pipelines` | `all` or list of names | Which pipelines may use the group. |

| Variable field | Type | Meaning |
|---|---|---|
| `value` | string | The value of a plain variable. A secret variable never takes one. |
| `secret` | boolean | True makes the variable secret. |
| `isReadOnly` | boolean | True makes the variable read-only at run time. |
| `rotate` | boolean | On a secret variable, true rewrites its value from the environment on every apply while it is declared. |

A secret's value comes from `AZDO_SECRET_<GROUP>_<NAME>` when the warden creates it, makes a plain variable secret, or rotates it. In the larger policy above, `API_KEY` is created from `AZDO_SECRET_APP_API_KEY`.

### Pipelines (`pipelines`)

The project's `pipelines` section is keyed by pipeline name, or by `\folder\name` when two pipelines share a name. It holds YAML pipelines; a classic pipeline the policy names is an error and is never written.

| Field | Type | Meaning |
|---|---|---|
| `previously` | string | The pipeline's former name, or `\folder\name`. |
| `folder` | string | The folder, such as `\ci`. `\` is the top folder. |
| `repository` | string | The Azure Repos Git repository of the same project that the pipeline reads. Needed to create the pipeline. |
| `branch` | string | The branch the pipeline reads by default, as `main` or `refs/heads/main`. |
| `yamlPath` | string | The path of the YAML file in the repository, such as `/azure-pipelines.yml`. Needed to create the pipeline. |

```yaml
pipelines:
  api-ci:
    repository: api
    branch: main
    yamlPath: /azure-pipelines.yml
```

A build validation policy and a pipeline permission can name a pipeline this section declares. The `pipelines` cycle runs before them, so one apply creates the pipeline and then the policy and the permission that name it.

### Pipeline permissions (`pipelines`)

The resources pipelines can be authorized on each take an optional `pipelines` field (service connections, environments, variable groups, agent queues and repositories). `all` opens the resource to every pipeline in the project, and a list names exactly the pipelines that may use it. A pipeline is named as the portal shows it, or with its folder (`\team\deploy`) when two pipelines share a name. Left out, the permission is not managed. The `pipeline-permissions` cycle applies the field on a preview API.

## Deletes (`owned`)

`owned` is the delete opt-in for one organization: a list of resource types the warden owns there. When a type is listed, a live object of that type that the policy does not declare is planned as a delete. When `owned` is absent or empty, a run creates and updates but never deletes, and removing an object from the policy stops managing it rather than removing it.

| Name | Object | Deleted by |
|---|---|---|
| `branch-policy` | a branch policy configuration, project-wide or on one repository | `branch-policies` |
| `repo-policy` | a repository policy configuration, project-wide or on one repository | `repo-policies` |
| `service-connection` | a service connection, removed from the declaring project | `service-connections` |
| `environment` | a pipeline environment | `environments` |
| `environment-check` | an approval or business hours check on an environment that declares `checks` | `environments` |
| `variable-group` | a variable group, removed from the declaring project | `variable-groups` |
| `variable` | a variable in a group that declares `variables` | `variable-groups` |
| `agent-queue` | a project's agent queue | `agent-queues` |
| `pipeline` | a YAML pipeline (build definition) and its builds; never a classic pipeline | `pipelines` |
| `project` | a project | no cycle |
| `repo` | a Git repository | no cycle |
| `agent-pool` | an organization agent pool | no cycle |
| `pipeline-permission` | a pipeline's permission on a resource | no cycle |

The last four names are accepted and change nothing, because the cycles for those objects never delete. Inside a project, ownership reaches only the sections the project declares. A project with no `variableGroups` field has none of its variable groups deleted, whatever `owned` says.

Owned deletes still pass a guardrail before an apply. The removal cap refuses an apply in which one type's deletes are more than a fraction of that type's live objects. That fraction is 0.25 unless `--removal-cap-fraction` sets it. A blocked apply exits with code 1, and `--allow-guardrail-override` lets it go ahead ([CLI.md](CLI.md)).

## Renames (`previously`)

`previously` gives the former name of an object. Projects and repositories take it, and so do pipelines. Service connections and variable groups take it as well:

```yaml
orgs:
  acme:
    projects:
      Platform:
        previously: OldName
        repos:
          api:
            previously: old-api
```

When no live object has the declared name and one still carries the old name, the cycle plans a rename. It updates the existing object and does not delete the old one to create the new one, so the rename never counts against the removal cap. Once the rename is applied, `previously` matches nothing, and it can stay in the policy or go.

A project's former name travels with its scope to every cycle that runs there, so a dry run before the rename still reads the project's repositories, policies and other sections under the old name.
