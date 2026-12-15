# azure-devops-warden

Keep an Azure DevOps organization and its projects in a declared state, with guardrails and drift correction.

You write a policy that says how the organization should look, down to its branch policies and service connections, and the warden compares it with the organization, prints a plan, and in `apply` mode makes the organization match. It supports Azure DevOps Services.

- [Setup](SETUP.md): the identity and its permissions, the token, and how to adopt a project that already exists
- [Policy](POLICY.md): every field of the policy file
- [CLI](CLI.md): the commands, their flags and exit codes
- [Cycles](CYCLES.md): what each cycle reads and writes, and the settings no cycle can hold
- [CI](CI.md): running the warden from Azure Pipelines or GitHub Actions

## A first dry run

You need Node 24 or later, an identity that is a member of the organization, and a token for it in an environment variable ([SETUP.md](SETUP.md)). Then write a small policy:

```yaml
# governance.yml
orgs:
  acme:
    projects:
      Platform:
        pipelineSettings:
          enforceJobAuthScope: true
        branchPolicies:
          - { type: minimum-reviewers, refName: main, minimumApproverCount: 2 }
```

and run the warden in the same directory:

```bash
npx @intentius/azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN
```

The policy above declares its branch policy on the project, so it covers the `main` branch of every repository in the project. A branch policy under `repos.<name>.branchPolicies` covers that repository alone.

The default mode is a dry run. It sends only reads and prints one line per change it would make, and `--mode apply` writes the plan. In CI, pin the version as `@intentius/azure-devops-warden@<version>`, as the [CI page](CI.md) shows, so a new release cannot change what a pipeline does before you have read it. To start from what an existing project already holds, `dump` writes its live state as a policy that plans no change ([SETUP.md](SETUP.md)).

## What it reconciles

| Cycle | Reconciles |
|---|---|
| `projects` | project description, creation and rename |
| `repos` | Git repositories: creation, rename, default branch, disabled state |
| `pipeline-settings` | the project's pipeline settings, such as job authorization scope and fork protection |
| `pipelines` | YAML pipelines: creation, rename, folder, repository, branch and YAML path |
| `branch-policies` | branch policies: reviewers, build validation, comment resolution, work item linking, merge strategy and status checks |
| `repo-policies` | repository policies: case enforcement, file size, path length and reserved names |
| `environments` | pipeline environments and their approval, business hours and task checks |
| `service-connections` | service connections, including sharing into other projects |
| `variable-groups` | variable groups and their variables, with secrets by presence |
| `agent-pools` | organization agent pools |
| `agent-queues` | a project's agent queues |
| `pipeline-permissions` | which pipelines may use a service connection, environment, variable group, agent queue or repository |

A field the policy leaves out is never read for a change, compared or written. Deletes are off until the organization's `owned` list names a type, and even then a removal cap refuses an apply that would delete more than a quarter (by default) of one type's live objects ([POLICY.md](POLICY.md)). A rename declared with `previously` is an update, never a delete followed by a create. The warden keeps no state file: names in the policy are the keys, and ids are looked up on every run.

Two cycles use APIs that the 7.1 REST reference offers only as previews, the checks half of `environments` and `pipeline-permissions`. [CYCLES.md](CYCLES.md) has the endpoints and api-version of every cycle beside the Terraform provider resources for the same settings.

Some strong controls in Azure DevOps have no documented REST API, among them the organization's Policies page, and Advanced Security enablement has only a 7.2 preview one. `azure-devops-warden report` lists them with the page to check each one on, next to a count of what the policy holds.

## As a chant workspace member

The package ships a `forge-governance` member kind for [chant](https://github.com/INTENTIUS/chant) workspaces. A directory that holds a governance policy is a member, so `chant workspace ls` and `chant workspace graph` list the policy beside the rest of the estate:

```json
{
  "pins": [{ "package": "@intentius/azure-devops-warden", "version": "<this version>" }],
  "members": [{ "name": "azure-devops", "dir": "governance", "kind": "forge-governance" }]
}
```

The kind is data in `workspace-kinds.json`, exported at `@intentius/azure-devops-warden/workspace-kinds`, which chant reads without importing the package.

| Part | Value |
|---|---|
| Probe | `governance.yml` or `governance.ts` in the member's directory |
| Member file | `governance.yml` must pass `schemas/governance.schema.json`, and `chant workspace check` reports a file that does not |
| Graph | `dist/graph-reader.mjs` draws the policy as declared, with no Azure DevOps call |
| Drift | `dist/drift-reader.mjs` runs every cycle as a dry run for `chant workspace drift` |

The graph draws these nodes:

| Object | Node id |
|---|---|
| organization | `org/{org}` |
| project | `project/{org}/{project}` |
| repository | `repo/{org}/{project}/{repo}` |
| branch or repository policy | `policy/{org}/{project}/{repo or *}/{key}` |
| service connection | `connection/{org}/{project}/{name}` |
| environment | `environment/{org}/{project}/{name}` |

Each object has an edge to the project or organization that holds it. A policy on one repository points at that repository instead, and a service connection also points at each project it is shared into. `reconcile --plan-json` addresses its entries by the same ids, so a member's plan and its drift sit on the same nodes ([CLI.md](CLI.md)).

### Drift

`chant workspace drift --member <name>` loads the member's `governance.yml`, or its `governance.ts` when there is no YAML file, and runs every cycle in a dry run against the organization. Each node of the member's graph gets one record. A node is in sync, or drifted with the fields that differ, or not observed when a cycle could not read it, so a read that did not finish never reads as clean. A field that holds a secret, and every value of a variable group or service connection, is reported as changed without its values. No write is sent.

chant makes no call to Azure DevOps itself, so the connection comes from the kind's `drift.config` and from the environment of the `chant` process:

| Setting | Meaning |
|---|---|
| `tokenEnv` | The variable holding the token. Default `AZDO_TOKEN`. |
| `orgEnv` | The variable holding the organization name or URL. Default `AZDO_ORG`. When the variable is unset and the policy declares exactly one organization, that one is read. |
| `org` | The organization itself, in place of `orgEnv`. |
| `auth` | `bearer` (the default) or `pat`, as `--auth` does. |
| `requestBudget` | The most requests one read may send. Default 1000. |

When the reader cannot start it answers with the refusal `no-drift-read`, whose message names what to fix. That happens when the token variable is unset or empty, when no organization is given and the policy declares more than one, or when the policy is missing, does not load or does not declare the organization. A `--resource` the policy does not declare is refused the same way. It also happens when the organization turns the token away or cannot be reached. A read other than a live read, or one for a stack, is refused with `read-unsupported`.

`reconcile --drift-issue` keeps one issue open in a GitHub, GitLab or Forgejo repository while the organization drifts, and closes it when the organization matches the policy again ([CLI.md](CLI.md)).

## Tests

`npm test` runs the unit suite, which needs no network. `just e2e` builds the CLI and runs the end-to-end suite against a mock of Azure DevOps on localhost that follows the REST reference at api-version 7.1. Its cycle scenarios plan and apply a policy, change the object behind the warden's back, and check that the next run finds and corrects the drift. A person can run the same scenarios against a throwaway organization with `just e2e-live`, as [e2e/README.md](https://github.com/INTENTIUS/azure-devops-warden/blob/main/e2e/README.md) describes. The suite has been run against a real organization, and that file lists what the run settled about the service.

## Related

This is a sibling of [github-warden](https://github.com/INTENTIUS/github-warden), [gitlab-warden](https://github.com/INTENTIUS/gitlab-warden) and [forgejo-warden](https://github.com/INTENTIUS/forgejo-warden), built on the shared reconcile primitive in [`@intentius/chant/reconcile`](https://github.com/INTENTIUS/chant). What this repository supplies is the Azure DevOps layer: a REST client for Azure DevOps Services, the policy types and schema, and the cycles.
