# CLI

```text
azure-devops-warden reconcile --org <name> --token-env <VAR> [flags]
azure-devops-warden --help | --version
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
| `--org <name or URL>` | The organization. Required, unless `--org-env` is given. |
| `--org-env <VAR>` | An environment variable holding the organization, in place of `--org`. |
| `--token-env <VAR>` | The environment variable holding the token. Required. |
| `--auth bearer\|pat` | `bearer` (the default) for a Microsoft Entra access token, `pat` for a personal access token scoped to one organization. |
| `--request-budget <n>` | The most requests the whole run may send, across every cycle. The default is 1000. |

A flag can also be written `--flag=value`. [SETUP.md](SETUP.md) covers the identity, the token and the connection flags in more detail.

### What a run does

1. It checks every flag, finds and reads the policy, and narrows it to the organization `--org` names. A policy can hold several organizations; the run reconciles only that one and prints a line for each of the others. A policy that does not declare that organization stops the run with exit code 2.
2. For each selected cycle, it resolves the scopes of the cycle's kind (`org:acme`, or `project:acme/Platform` for each declared project) and keeps those that declare the cycle's section. A cycle that no scope declares sends no request, and the run says so.
3. In each kept scope the cycle reads the live state, compares the fields the policy declares, and plans the changes. Reading sends only GET, apart from the POST requests a cycle's row in CYCLES.md lists as reads. A dry run stops here.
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

A scope is written as its id, such as `project:acme/Platform`, and values as JSON, so a string keeps its quotes.

Every plan line names the scope, the cycle, the change (`create`, `update` or `delete`), the object's type and name, and the field with its live and declared values. An update prints a line per field it changes, a create a line per field it sets, and a delete one line. When the policy is a folded `.ts` file, the line ends with `<-` and the place that set the value. That is `direct` for a value written in the policy itself; for a value a helper produced it names the helper and the argument or line to edit.

An apply adds `applied N, failed M` for each cycle and scope it wrote to. Errors go to stderr, one line per distinct error with every cycle and scope it came from, so an organization that refuses the token is reported once.

### Guardrails

Deletes happen only for the types the organization's `owned` list names ([POLICY.md](POLICY.md)). The removal cap then refuses an apply in which one type's deletes are more than `--removal-cap-fraction` of that type's live objects. Each type is measured against its own live count, so a large number of one type never makes a wipe of another look small. A rename declared with `previously` is an update and does not count.

A blocked cycle writes nothing in that scope, prints `blocked by a guardrail, nothing applied` with the reason, and the run exits with code 1. Running again with `--allow-guardrail-override` applies the same plan. A dry run whose plan the cap would block says so and still exits 0.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | The run finished. A dry run that found drift exits 0. |
| 1 | A guardrail blocked a cycle's apply. This takes precedence over code 3. |
| 2 | Bad arguments or a bad policy: a missing or unknown flag, a variable that is not set, an organization URL outside Azure DevOps Services, an unknown cycle name, no policy file, or a policy that does not validate. Nothing was sent. |
| 3 | A cycle errored in some scope, a change failed, the identity was refused (HTTP 401, 403 or a sign-in page), or the request budget ran out before the run finished. The message for a spent budget names `--request-budget`. |
