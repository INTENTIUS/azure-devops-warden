# Policy

The policy is the one file you write. It declares the state azure-devops-warden keeps for each Azure DevOps organization and for the projects in it. Flags, tokens and cycles all serve it.

The authoritative description of the policy is the `GovernanceConfig` type in `src/config/types.ts`, exported from the package root, and the JSON Schema shipped with the package at `schemas/governance.schema.json`. A test keeps the two in step.

## Three file formats

The same policy can be written as YAML, JSON or TypeScript. With no `--config` flag the warden reads `governance.yml` from the working directory, or `governance.ts` when there is no `governance.yml`. A JSON policy is read only when `--config` names it. When neither default file exists and no `--config` is given, the run stops with exit code 2 and this message:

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

A `.ts` policy exports the policy as its default export. Typing it with `satisfies GovernanceConfig` gives completion in an editor and a compile error on a misspelt key or an unknown `owned` name:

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

A folded policy also records where each field came from. When a field drifts, its plan line names the place to edit: the policy line that wrote it, the argument of a helper call, or the line inside the helper that set it. A YAML or JSON policy, or a `.ts` policy read in `run` mode, has no such record.

A property set to `undefined` is treated as absent, the way JSON leaves it.

## The shape

```ts
export default {
  orgs: {
    acme: {
      owned: ["branch-policy"],
      agentPools: { ... },
      projects: {
        Platform: {
          previously: "OldName",
          pipelineSettings: { ... },
          branchPolicies: [ ... ],
          repos: {
            api: { previously: "old-api", defaultBranch: "main", branchPolicies: [ ... ] },
          },
          serviceConnections: { ... },
          environments: { ... },
          variableGroups: { ... },
        },
      },
    },
  },
} satisfies GovernanceConfig;
```

Names are the keys. An organization is keyed by its name under `orgs`, a project by its name under `projects`, and so on down to the named objects in each section. The API addresses most objects by id, and the warden looks the ids up from the names, so a policy reads the way the portal does.

A project takes `description` and `create`, and a repository takes `defaultBranch` and `archived`, as [CYCLES.md](CYCLES.md) describes under `projects` and `repos`. `previously` renames either one.

Every field at every level is optional, and the policy `{}` is valid. A field you leave out is not managed. The warden never compares it with the live value and never writes it. Declaring one field of a section manages that field and nothing else in the section.

Each field the warden does not know, each value of the wrong type and each unknown name in `owned` stops the run with exit code 2 before any request is sent. The message gives the field's path, such as `orgs.acme.projects.Platform.extra: unknown field` or `orgs.acme.owned[1]: unknown name`. A name that is not a plain identifier is quoted in the path: `orgs["my-org"].projects["My App"]`.

The sections inside an organization and a project (`agentPools`, `pipelineSettings`, `branchPolicies`, `serviceConnections`, `environments`, `variableGroups`) each belong to one cycle, and that cycle defines their fields. [CYCLES.md](CYCLES.md) lists the cycles. Until a cycle reads a section, the schema accepts any object there and nothing is reconciled from it.

### `pipelineSettings`

A project's `pipelineSettings` section holds up to 19 optional booleans, named as the Azure DevOps build general settings API names them: `auditEnforceSettableVar`, `buildsEnabledForForks`, `disableClassicBuildPipelineCreation`, `disableClassicPipelineCreation`, `disableClassicReleasePipelineCreation`, `enableShellTasksArgsSanitizing`, `enableShellTasksArgsSanitizingAudit`, `enforceJobAuthScope`, `enforceJobAuthScopeForForks`, `enforceJobAuthScopeForReleases`, `enforceNoAccessToSecretsFromForks`, `enforceReferencedRepoScopedToken`, `enforceSettableVar`, `forkProtectionEnabled`, `isCommentRequiredForPullRequest`, `publishPipelineMetadata`, `requireCommentsForNonTeamMemberAndNonContributors`, `requireCommentsForNonTeamMembersOnly`, `statusBadgesArePrivate`. Declaring one manages it; the others stay as they are. [CYCLES.md](CYCLES.md) describes each field and the cycle.

```yaml
orgs:
  acme:
    projects:
      Platform:
        pipelineSettings:
          enforceJobAuthScope: true
          forkProtectionEnabled: true
```

### Scopes

The warden runs each cycle once per scope. A policy resolves to these scopes:

- `org:{org}` for each organization under `orgs`,
- `project:{org}/{project}` for each project under that organization's `projects`.

The policy above resolves to `org:acme`, `project:acme/Platform` and `project:acme/Payments`. Only declared projects become scopes. The warden never lists the organization's projects and takes charge of one the policy does not name.

## `owned`

`owned` is the delete opt-in for one organization: a list of resource types the warden owns there. When a type is listed, a live object of that type that the policy does not declare is planned as a delete. When `owned` is absent or empty, a run creates and updates but never deletes, and removing an object from the policy stops managing it rather than removing it.

The names `owned` accepts:

| Name | Object |
|---|---|
| `project` | a project in the organization |
| `repo` | a Git repository in a declared project |
| `branch-policy` | a project-wide branch policy |
| `repo-policy` | a branch policy on one repository |
| `service-connection` | a service connection |
| `pipeline-permission` | a pipeline's permission on a protected resource |
| `environment` | a pipeline environment |
| `environment-check` | an approval or check on an environment |
| `variable-group` | a variable group |
| `agent-pool` | an organization agent pool |
| `agent-queue` | a project's agent queue |

A listed type takes effect through the cycle that reconciles it; CYCLES.md gives the type names each cycle deletes. Inside a project, ownership only reaches the sections the project declares: a project with no `variableGroups` field has none of its variable groups deleted, whatever `owned` says.

Owned deletes still pass a guardrail before an apply. The removal cap refuses an apply in which one type's deletes are more than a fraction of that type's live objects. The fraction is 0.25 unless `--removal-cap-fraction` sets it. A blocked apply exits with code 1, and `--allow-guardrail-override` lets it go ahead. [CLI.md](CLI.md) has the flags.

## `previously`

`previously` gives the former name of a project or a repository:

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

When no live object has the declared name and one still carries the old name, the cycle that reconciles projects or repositories plans a rename: an update of the existing object, never a delete of the old one and a create of the new one. Because it is an update, it never counts against the removal cap. Once the rename is applied, `previously` matches nothing and can stay in the policy or be removed.

`previously` is accepted on a project and on a repository, and nowhere else. The project's former name travels with its scope, and a repository's with the repository's entry, to every cycle that runs there.
