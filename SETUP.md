# Setup

azure-devops-warden can run with no stored secret. A pipeline signs in to Microsoft Entra as a service principal through workload identity federation, asks Entra for an access token for Azure DevOps, and hands that token to the warden with `--auth bearer`. The token lasts about an hour and lives only as long as the run. Nothing else is kept: no password, no certificate and no personal access token.

This page covers that path first, then the personal access token (PAT) mode for places where Entra sign-in is not available.

The warden supports Azure DevOps Services only. It takes an organization name, `https://dev.azure.com/{org}` or `https://{org}.visualstudio.com`, and refuses any other URL, Azure DevOps Server collections included, with exit code 2.

## The identity

Whichever mode you use, the identity behind the token has to be a member of the organization:

1. Create the identity. For the keyless path this is a Microsoft Entra app registration (its service principal) or a managed identity, in the tenant the organization is connected to.
2. Add it on the **Users** page of **Organization settings** with **Add users**, entering the name of the service principal or managed identity. Use the object ID shown under **Enterprise applications** in Entra, not the one under **App registrations**.
3. Give it an access level. Basic or higher is needed for anything under Azure Repos; Stakeholder access does not include it.
4. Grant it the permissions for the settings your policy declares, for example by adding it to the project's administrators group for each project the policy names.

Adding the identity to an Entra group is not enough on its own. Azure DevOps needs the identity added to the organization directly.

## Keyless in Azure Pipelines

Create an Azure Resource Manager service connection that uses workload identity federation and the service principal from above. The `AzureCLI@2` task signs in through that connection, so the script can ask for a token for the Azure DevOps resource (`499b84ac-1321-427f-aa17-267ca6975798`) and pass it on:

```yaml
steps:
  - task: AzureCLI@2
    displayName: reconcile the organization
    inputs:
      azureSubscription: azure-devops-warden   # the federated service connection
      scriptType: bash
      scriptLocation: inlineScript
      inlineScript: |
        export AZDO_TOKEN="$(az account get-access-token \
          --resource 499b84ac-1321-427f-aa17-267ca6975798 \
          --query accessToken -o tsv)"
        npx @intentius/azure-devops-warden reconcile \
          --org acme --token-env AZDO_TOKEN --auth bearer
```

The connection stores no secret: Azure Pipelines presents a short-lived federated token to Entra each time the task runs.

## Keyless in GitHub Actions

Add a federated credential to the app registration for the repository and branch that runs the warden (issuer `https://token.actions.githubusercontent.com`, subject such as `repo:acme/governance:ref:refs/heads/main`). The workflow then signs in with OpenID Connect and needs no stored secret either:

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  reconcile:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: azure/login@v2
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          allow-no-subscriptions: true
      - run: |
          export AZDO_TOKEN="$(az account get-access-token \
            --resource 499b84ac-1321-427f-aa17-267ca6975798 \
            --query accessToken -o tsv)"
          npx @intentius/azure-devops-warden reconcile \
            --org acme --token-env AZDO_TOKEN --auth bearer
```

The client and tenant IDs are not secrets, so they can live in repository variables.

## From a workstation

Sign in with the Azure CLI, as yourself or as the service principal, and request a token the same way:

```bash
az login
export AZDO_TOKEN="$(az account get-access-token \
  --resource 499b84ac-1321-427f-aa17-267ca6975798 \
  --query accessToken -o tsv)"
azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN
```

`--auth bearer` is the default, so it can be left out.

## A personal access token for one organization

When Entra sign-in is not an option, a PAT works with `--auth pat`. Create it scoped to the one organization the warden governs:

1. Sign in to `https://dev.azure.com/{org}` and choose **New Token** on the **Personal access tokens** page of **User settings**.
2. In **Organization**, pick that organization by name.
3. Set a short expiration and select only the scopes the declared settings need.
4. Create it, copy the value once, and store it in your secret store.

Then put it in an environment variable and name that variable:

```bash
export AZDO_PAT="..."   # from your secret store
azure-devops-warden reconcile --org acme --token-env AZDO_PAT --auth pat
```

A PAT goes out as HTTP Basic authentication with an empty user name. It belongs to the person who created it and carries their access, which is why the keyless path above is the one to prefer.

## Connection flags

| Flag | Meaning |
|---|---|
| `--org <name or URL>` | The organization. Required, unless `--org-env` is given. |
| `--org-env <VAR>` | An environment variable holding the organization, in place of `--org`. |
| `--token-env <VAR>` | The environment variable holding the token. Required. |
| `--auth bearer` or `--auth pat` | `bearer` (the default) for a Microsoft Entra access token, `pat` for a personal access token. |
| `--request-budget <n>` | The most requests one run may send. The default is 1000. |

A missing `--org` or `--token-env`, a variable that is not set, or an unsupported organization URL stops the warden before it sends anything, with exit code 2 and a message naming the flag.

The token is read only from the variable `--token-env` names. The warden never takes it as a flag, never prints it, and leaves it out of every error message.

## Access errors

When Azure DevOps answers with 401, 403, or a sign-in page, the warden stops with exit code 3 and one message that names the organization and says the identity is missing, expired or lacks access. Check that the token is current, that the identity is a member of the organization with an access level, and that it holds the permissions above.

## Rate limits and the request budget

Azure DevOps limits each identity to a share of its throughput over a sliding five-minute window. The warden reads the `Retry-After` and `X-RateLimit-Remaining` headers and waits when the service asks it to, so a large run slows down instead of failing. A 5xx answer or a network error is retried a few times with backoff.

Every request counts against the run's request budget. An organization with many projects can need more than the default of 1000; when the budget runs out the run stops, reports the work it did not reach, and the message names `--request-budget`, which raises it.

## Adopting an existing project

A project that already holds branch policies, service connections and variable groups needs a starting policy that describes it as it is. `dump` writes one from the live state, sending only reads:

```sh
azure-devops-warden dump --org acme --token-env AZDO_TOKEN --project Platform --out governance.yml
azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN
```

The dry run that follows plans nothing: every section matches what the project holds. From there:

1. Read the comments at the top of the file. They name each object the dump left out and say why; an enterprise managed policy is one example.
2. Cut the policy down to what you want the warden to hold. A section you remove is no longer read or changed.
3. Change a value and run a dry run to see the one change it plans.
4. Add `owned` for the types whose undeclared objects should be deleted, once the policy names everything of that type you mean to keep. The dump never writes `owned`, so until then nothing is deleted.

Secret variables come out as `secret: true` with no value, and a service connection's credential is listed by name under `secretParameters`. The live values stay where they are; the environment variables `AZDO_SECRET_...` are needed only to create a secret or to rotate one. [CLI.md](CLI.md) has the flags, including `--format ts` for a TypeScript policy.

## Reading drift from a chant workspace

`chant workspace drift --member <name>` reads a member of the `forge-governance` kind through the package's drift reader, `dist/drift-reader.mjs`. It loads the member's policy from `governance.yml`, or from `governance.ts` when there is no YAML file. Then it runs every cycle in a dry run against the organization and writes one record per node of the member's graph. A record says the node is in sync, or drifted with the fields that differ, or not observed when a cycle could not read it. No write is sent.

The connection comes from the kind's `drift.config` and from the environment of the `chant` process, because chant makes no call to Azure DevOps itself:

| Setting | Meaning |
|---|---|
| `tokenEnv` | The variable holding the token. Default `AZDO_TOKEN`. |
| `orgEnv` | The variable holding the organization name or URL. Default `AZDO_ORG`. When the variable is unset and the policy declares exactly one organization, that one is read. |
| `org` | The organization itself, in place of `orgEnv`. |
| `auth` | `bearer` (the default) or `pat`, as `--auth` does. |
| `requestBudget` | The most requests one read may send. Default 1000. |

The reader reads one organization, so only the nodes of that organization are reported. A field that holds a secret, and every value of a variable group, service connection or secure file, is reported as changed without its values.

When the reader cannot start, it answers with a refusal and not an error. The refusal code is `no-drift-read` and its message names what to fix. That happens if the token or organization variable is unset or empty, if the policy is missing or does not load, or if the policy does not declare the organization. It also happens if the organization turns the token away or cannot be reached.
