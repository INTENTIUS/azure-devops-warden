# CLI

```text
azure-devops-warden reconcile --org <name> --token-env <VAR> [flags]
azure-devops-warden repos --org <name> --token-env <VAR> [--project <a,b>] [--out <file>]
azure-devops-warden dump --org <name> --token-env <VAR> --project <a,b> [--cycles <a,b>] [--format yml|ts] [--out <file>]
azure-devops-warden report --org <name> --token-env <VAR> [--config <file>] [--format md|json] [--out <file>]
azure-devops-warden --help | -h | --version | -v
```

`reconcile` reads the policy, connects to one Azure DevOps organization, and runs each cycle once per scope that declares the cycle's section. The default is a dry run, which prints the plan and writes nothing. `--mode apply` writes it, cycle by cycle, after the guardrails pass.

`azure-devops-warden reconcile --help` prints the flags below.

## reconcile

### Flags

| Flag | Meaning |
|---|---|
| `--config <file>` | The policy file, relative to the working directory. Without it the warden reads `governance.yml`, else `governance.ts`, in the working directory. |
| `--config-mode fold\|run\|check` | How a `.ts` policy is read: folded without running it (`fold`, the default), imported (`run`), or both and compared (`check`). See [POLICY.md](POLICY.md). |
| `--mode dry-run\|apply` | `dry-run` (the default) plans and writes nothing; `apply` writes the plan. |
| `--cycles <a,b>` | Run only these cycles, in registry order. Without it every cycle runs. [CYCLES.md](CYCLES.md) lists them. |
| `--removal-cap-fraction <f>` | The largest fraction of one type's live objects an apply may delete, above 0 and at most 1. The default is 0.25. |
| `--allow-guardrail-override` | Apply a plan a guardrail blocked. |
| `--plan-json <file>` | Also write the plan as a chant change-set part, described under Change-set part below. A dry run only: with `--mode apply` the run exits 2. |
| `--member <name>` | The workspace member the part names. Without it, the name of the policy file's directory. Needs `--plan-json` or `--drift-issue`. A blank name, or a policy at the filesystem root with no `--member`, exits 2. |
| `--drift-issue` | Keep one issue open while the dry run finds drift: it opens the issue, updates it when the drift changes, and closes it on the first run that finds none. See Drift issue below. A dry run over every cycle only: with `--mode apply` or `--cycles` the run exits 2. |
| `--drift-issue-repo <owner/name>` | The repository the issue lives in. Without it the repository of the CI job is read, else the `origin` remote. On GitLab it is the project path or id. |
| `--drift-issue-forge github\|gitlab\|forgejo` | The kind of forge, for a repository whose host is not github.com, gitlab.com or codeberg.org. |
| `--drift-issue-token-env <VAR>` | The environment variable holding the forge token. Without it the token is read from `CHANT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` on GitHub, `CHANT_FORGEJO_TOKEN`, `FORGEJO_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` on Forgejo, and `CHANT_GITLAB_TOKEN`, `GITLAB_TOKEN` or `CI_JOB_TOKEN` on GitLab, in that order. |
| `--org <name or URL>` | The organization. Required, unless `--org-env` is given. |
| `--org-env <VAR>` | An environment variable holding the organization, in place of `--org`. |
| `--token-env <VAR>` | The environment variable holding the token. Required. |
| `--auth bearer\|pat` | `bearer` (the default) for a Microsoft Entra access token, `pat` for a personal access token scoped to one organization. |
| `--request-budget <n>` | The most requests the whole run may send, across every cycle. The default is 1000. |

A flag can also be written `--flag=value`. [SETUP.md](SETUP.md) covers the identity, the token and the connection flags in more detail.

### What a run does

1. It checks every flag, finds and reads the policy, and narrows it to the organization `--org` names. A policy can hold several organizations; the run reconciles only that one and prints a line for each of the others. A policy that does not declare that organization stops the run with exit code 2.
2. For each selected cycle, it resolves the scopes of the cycle's kind (`org:acme`, or `project:acme/Platform` for each declared project) and keeps those that declare the cycle's section. A cycle that no scope declares sends no request, and the run says so.
3. In each kept scope the cycle reads the live state, compares the fields the policy declares, and plans the changes. Reading sends only GET requests. A dry run stops here.
4. In an apply, the guardrails run on each cycle's plan in each scope, and a plan that passes is written one change at a time.

A scope that fails is reported and the other scopes still run. Every request counts against one budget for the whole run.

### Output

The first line says whether the run is a dry run or an apply. Each cycle in each scope then prints a summary line and one line per change:

```text
dry run (nothing is written) for organization acme
<scope> <cycle>: <n> to create, <n> to update, <n> to delete
<scope> <cycle>: update <type> <name> <field>: <live value> -> <declared value> <- <origin>
<scope> <cycle>: create <type> <name> <field>: <declared value> <- <origin>
<scope> <cycle>: delete <type> <name>
```

A cycle may add a line `<scope> <cycle>: warning: <text>` for something it reports and does not change, such as a public project. A warning does not change the exit code.

A cycle that left declared objects out of its plan because of a mistake in the policy, such as a reviewer that matches no identity, never says `no changes`. Its summary line reads `<scope> <cycle>: <n> errors left declared entries unplanned, and nothing else changes`, or adds `; <n> errors left declared entries unplanned` to the counts, and each error goes to stderr.

A scope is written as its id, such as `project:acme/Platform`, and values as JSON, so a string keeps its quotes.

Every plan line names the scope, the cycle, the change (`create`, `update` or `delete`), the object's type and name, and the field with its live and declared values. An update prints a line per field it changes, a create a line per field it sets, and a delete one line. When the policy is a folded `.ts` file, the line ends with `<-` and the place that set the value. That is `direct` for a value written in the policy itself; for a value a helper produced it names the helper and the argument or line to edit.

An apply adds `applied N, failed M` for each cycle and scope it wrote to. Errors go to stderr, one line per distinct error with every cycle and scope it came from, so an organization that refuses the token is reported once.

### Change-set part

`--plan-json <file>` writes the run's plan as a part that `chant` composes with the plans of the other members of a workspace into one change set. The part has lexicon `azure-devops` and planner `warden`, names the member, and holds one entry per planned change, carrying the cycle's governance verb and the scope id. The file is written after the run, whatever the plan holds, and the printed plan is unchanged.

An entry's address is the graph node id of the object, such as `repo/acme/Platform/api`, or `<node id>#<type>[<key>]` for a change inside a node, such as `project/acme/Platform#variable-group[release]`. The ids are the ones `chant workspace graph` draws for the policy. An entry holds the type and name of the object and the fields that change, and never a secret value.

When a cycle errored or the request budget skipped one, the plan is incomplete: the member is marked `failed`, has no plan digest, and names what is missing, and the entries the other cycles planned stay in the part.

### Drift issue

`--drift-issue` keeps one issue open in the policy's repository while a dry run finds drift. It works where that repository is on GitHub, GitLab or Forgejo. It does not work on Azure Repos: Azure DevOps has work items and no issues, and a drift work item on Azure DevOps is not supported. When the repository is on Azure Repos the run exits 2 with that message and sends nothing.

The repository is found in this order. A job on Azure Repos is recognised first, from the Azure Pipelines variables `BUILD_REPOSITORY_PROVIDER` (`TfsGit` or `TfsVersionControl`) and `BUILD_REPOSITORY_URI`, or from an `origin` remote on `dev.azure.com`, `ssh.dev.azure.com`, `<org>.visualstudio.com` or `vs-ssh.visualstudio.com`; `--drift-issue-repo` does not override it. Otherwise a GitHub Actions, GitLab CI or Forgejo Actions job names its own repository and API. An Azure Pipelines job on a GitHub or external Git repository gives its repository in `BUILD_REPOSITORY_URI` and links the pipeline run from the issue. Any other run reads the `origin` remote.

The token that writes the issue belongs to the forge and is separate from the Azure DevOps token that `--token-env` names. The issue's marker names `dev.azure.com/<org>`, so one repository can hold the issues of several organizations. The body lists each drifted node by its graph node id (for example `project/acme/Platform`) with the attribute paths that differ. A secret-bearing attribute shows `(sensitive)` and no value. A run that could not read part of the organization leaves the issue as it is. The run prints one line, such as `Drift issue: opened #4 <url>`, and exits 3 if the forge refuses the issue.

### Guardrails

Deletes happen only for the types the organization's `owned` list names ([POLICY.md](POLICY.md)). The removal cap then refuses an apply in which one type's deletes are more than `--removal-cap-fraction` of that type's live objects. Each type is measured against its own live count, so a large number of one type never makes a wipe of another look small. A rename declared with `previously` is an update and does not count.

A blocked cycle writes nothing in that scope, prints `blocked by a guardrail, nothing applied` with the reason, and the run exits with code 1. Running again with `--allow-guardrail-override` applies the same plan. A dry run whose plan the cap would block says so and still exits 0.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | The run finished. A dry run that found drift exits 0. |
| 1 | A guardrail blocked a cycle's apply. This takes precedence over code 3. |
| 2 | Bad arguments or a bad policy: a missing or unknown flag, a variable that is not set, an organization URL outside Azure DevOps Services, an unknown cycle name, no policy file, or a policy that does not validate. Nothing was sent. A name in the policy that the organization cannot resolve, such as an environment approver or a branch policy reviewer that matches no identity, also exits 2, after the reads; the objects that name it are not written. |
| 3 | A cycle errored in some scope, a change failed, the identity was refused (HTTP 401, 403, or a sign-in page or a redirect to it), or the request budget ran out before the run finished. The message for a spent budget names `--request-budget`. |

## repos

`repos` writes the organization's Git repositories in the JSON that `chant workspace check --forge-repos <file>` reads. An org workspace (`scope: "org"`) holds one `repo` member per repository, and chant compares those members with this list: a repository the list holds that no member names is WSP014, and a member naming one the list lacks is WSP015. `azure-devops-warden repos --help` prints the flags.

```sh
azure-devops-warden repos --org acme --token-env AZDO_TOKEN --out repos.json
chant workspace check --forge-repos repos.json
```

| Flag | Meaning |
|---|---|
| `--project <a,b>` | List only these projects. Without it, every project the identity can read is listed. A name the identity cannot read exits 2 and writes nothing. Names match without regard to case. |
| `--out <file>` | Write the list to this file, creating its directory. Without it the list goes to standard output. |
| `--org`, `--org-env`, `--token-env`, `--auth`, `--request-budget` | The connection flags, as for `reconcile`. |

The command takes no policy file and sends only GET requests: the project list, paged with `$top` and `$skip`, then one repository list per project. The Azure DevOps reference documents no paging for the repository list, so a project's repositories come in one response. Disabled repositories are included.

The output is a JSON object with `forge` (`azure-devops`), `org` and `repos`, sorted by URL so a run with no change writes the same bytes:

```json
{
  "forge": "azure-devops",
  "org": "acme",
  "repos": [
    { "url": "https://dev.azure.com/acme/Platform/_git/api" },
    { "url": "https://dev.azure.com/acme/Platform/_git/legacy", "archived": true }
  ]
}
```

Each URL is the repository's HTTPS `remoteUrl` with any user part removed. A repository whose `remoteUrl` leaves out the project segment (`https://dev.azure.com/acme/_git/Platform`, the form the reference shows for a repository named like its project) is written with the project in place. A repository with `isDisabled` is written with `archived: true`; chant does not require a member for it, and a member naming it is not reported.

chant matches a `repo` member to the list by the repository it names. The member may use the HTTPS URL or the SSH one when chant is `@intentius/chant@0.124.123` or later.

| Code | Meaning |
|---|---|
| 0 | The list was written. |
| 2 | A missing or unknown flag, an unset variable, or a `--project` the identity cannot read. |
| 3 | A request failed, the identity was refused, the request budget ran out, or the file could not be written. |

## dump

`dump` reads the live state of one or more projects and writes it as a policy. Reconciling that policy against the same state plans nothing, so it is a starting file for adopting a project the warden has not managed before. [SETUP.md](SETUP.md) walks through that. `azure-devops-warden dump --help` prints the flags.

```sh
azure-devops-warden dump --org acme --token-env AZDO_TOKEN --project Platform,Data --out governance.yml
azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN
```

| Flag | Meaning |
|---|---|
| `--project <a,b>` | The projects to write. Required. A name the identity cannot read exits 2 and writes nothing. Names match without regard to case and are written as the organization spells them. |
| `--cycles <a,b>` | Write only these cycles' sections. Without it every cycle writes its own. An unknown name exits 2. |
| `--format yml\|ts` | YAML, the default, or a TypeScript module whose default export `satisfies GovernanceConfig` and folds under `--config-mode fold`. Without `--format`, an `--out` file ending in `.ts` is written as TypeScript. |
| `--out <file>` | Write the policy to this file, creating its directory. Without it the policy goes to standard output, and nothing else does. |
| `--org`, `--org-env`, `--token-env`, `--auth`, `--request-budget` | The connection flags, as for `reconcile`. |

No policy file is read, and every request is a GET. Each cycle writes its own sections from what the project holds, whatever a policy would name. Organization cycles (projects, agent pools) run once and project cycles once per project. In the written policy:

- Objects are named and ids never appear. Each reference to another object is written by a name that resolves back to that object alone. A pipeline gets its folder (`\team-a\deploy`) when two pipelines share its name.
- No secret value appears. A secret variable is written as `secret: true` with no value. A service connection's credential is never written; a parameter the API returns as null, or whose name reads as a credential, is listed under `secretParameters` with no value.
- There is no `owned` list, so nothing is deleted until its author adds one.
- Keys are sorted at every level, so two dumps of the same state are byte-identical.

What cannot be written that way is left out and named in a comment at the top of the file, and standard error says how many were. These are left out:

| What | Why |
|---|---|
| A reference with no name that resolves to it alone: a reviewer, an approver, a pipeline, a repository | The policy keys on names. The configuration or check that holds it is left out. |
| Two or more branch or repository policy configurations with the same key | `reconcile` treats them as an ambiguity and writes neither. |
| A policy configuration with more than one scope entry | `reconcile` does not match it; the comment gives its id so it can be split by hand. |
| An enterprise managed policy configuration | `reconcile` never changes or deletes it. The comment gives its key and id. |
| A variable group linked to Key Vault | `reconcile` reports it and does not write it. |
| A hosted agent pool, and the queue of a hosted or autoProvision pool | The warden has nothing to set on the pool, and the service places those queues. |
| A second approval or business hours check, task checks that share a name, a task check with no name, and a check of another type | `reconcile` manages one of each and keys a task check on its name. |

A public project is written with its other sections and named in a comment: visibility is not a policy field, and `reconcile` warns about it.

| Code | Meaning |
|---|---|
| 0 | The policy was written. |
| 2 | A missing or unknown flag, an unset variable, an unknown cycle, or a `--project` the identity cannot read. Nothing is written. |
| 3 | A request failed, the identity was refused, the request budget ran out, or the file could not be written. |

## report

`report` says what the warden holds in the organization and what it cannot. It reads the policy as `reconcile` does, runs a dry run of every registered cycle, and prints the result without sending a single write. `azure-devops-warden report --help` prints the flags.

```sh
azure-devops-warden report --org acme --token-env AZDO_TOKEN --out report.md
azure-devops-warden report --org acme --token-env AZDO_TOKEN --format json --out report.json
```

| Flag | Meaning |
|---|---|
| `--config <file>` | The policy file, as for `reconcile`. Without it, `governance.yml` and then `governance.ts` in the working directory. |
| `--config-mode fold\|run\|check` | How a `.ts` policy is read, as for `reconcile`. |
| `--format md\|json` | Markdown (the default) or JSON. The JSON validates against `schemas/report.schema.json`, which the package ships. |
| `--out <file>` | Write the report to this file, creating its directory. Without it the report goes to standard output. |
| `--org`, `--org-env`, `--token-env`, `--auth`, `--request-budget` | The connection flags, as for `reconcile`. |

The report has these parts:

- Held. One row per scope and cycle that ran. A row gives the number of objects the policy declares and the number that already match. It gives the numbers a dry run would create, update and delete. A last column says whether the cycle runs on a preview API. The counts are those of `reconcile --mode dry-run` for the same policy and state. A cycle is marked preview when a request it sent went to an API area that `src/auth/api-versions.ts` marks as preview. Cycles that no scope declares are listed as not declared.
- Warnings. What the cycles raise and do not change. A public project, a Key Vault-linked variable group and a service connection that is not ready are examples. So are a policy configuration that spans several scopes or is enterprise managed, and an environment check of a type the warden leaves alone.
- Not held. The settings no cycle can hold, each with the page to check it on and its documentation. They are listed in the Not held section of [CYCLES.md](CYCLES.md). The report states that the warden does not read or write them.

The report holds no secret value: a cycle never puts one in what it reports, and the token is never printed.

| Code | Meaning |
|---|---|
| 0 | The report was written, whatever it found. Drift and warnings do not change the code. |
| 2 | A missing or unknown flag, an unset variable, an unknown format, no policy file, a policy that does not validate, or an organization the policy does not declare. Nothing was sent. |
| 3 | A read failed, the identity was refused, the request budget ran out, or the file could not be written. The report is still written with the reads that failed listed in it. |
