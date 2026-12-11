# Running the warden in CI

The steady state for a policy is a pipeline. A dry run on each pull request to the policy shows the plan before merge. An apply on the main branch keeps the organization converging on the merged policy, and a scheduled run corrects drift that happens between changes, or reports it if you prefer alerts to correction.

The warden does not generate this file. You write it, and the two below are starting points: one for Azure Pipelines and one for GitHub Actions. Both are keyless. Each signs in to Microsoft Entra with workload identity federation, asks for an access token for Azure DevOps, and passes it to the warden with `--token-env` and `--auth bearer`, so no secret is stored for Azure DevOps.

The job fails on any exit code other than 0, and [CLI.md](CLI.md) lists them. A guardrail block (exit code 1) failing the job is what you want, since it means a person should read the plan.

## Azure Pipelines

This file assumes the policy lives in an Azure Repos Git repository as `governance.yml`. It also needs an Azure DevOps service connection named `azure-devops-warden` that uses workload identity federation with the service principal or managed identity from [SETUP.md](SETUP.md). The `AzureCLI@3` task signs in through that connection, and its script asks for the token.

```yaml
# azure-pipelines.yml in the policy repository
trigger:
  branches:
    include: [main]

schedules:
  - cron: "17 4 * * *"          # daily drift run, in UTC
    displayName: drift
    branches:
      include: [main]
    always: true

pool:
  vmImage: ubuntu-latest

steps:
  - task: NodeTool@0
    inputs:
      versionSource: spec
      versionSpec: 24.x

  - task: AzureCLI@3
    displayName: reconcile
    inputs:
      connectionType: azureDevOps
      azureDevOpsServiceConnection: azure-devops-warden
      scriptType: bash
      scriptLocation: inlineScript
      inlineScript: |
        set -euo pipefail
        export AZDO_TOKEN="$(az account get-access-token \
          --resource 499b84ac-1321-427f-aa17-267ca6975798 \
          --query accessToken -o tsv)"
        mode=apply
        if [ "$(Build.Reason)" = "PullRequest" ]; then mode=dry-run; fi
        npx --yes @intentius/azure-devops-warden reconcile \
          --config governance.yml \
          --org acme --token-env AZDO_TOKEN --auth bearer \
          --mode "$mode"
```

YAML `pr:` triggers do not apply to Azure Repos Git. A pull request runs this pipeline through a build validation branch policy on the policy repository's main branch, and the warden can hold that policy itself:

```yaml
        repos:
          governance:
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: governance }
```

A run started by that policy has `Build.Reason` set to `PullRequest`, so the script runs a dry run and the plan appears in the job log. A push to main (`IndividualCI` or `BatchedCI`) and the schedule (`Schedule`) apply. For a schedule that only reports drift, set the mode to `dry-run` for `Schedule` too; the run exits 0 either way, and the job log holds the plan.

`--drift-issue` does not work here, because Azure DevOps has work items and no issues. A run whose policy repository is on Azure Repos stops with exit code 2 when it is given.

## GitHub Actions

When the policy lives on GitHub, the workflow signs in with OpenID Connect through `azure/login`. The app registration needs a federated credential for the repository, with a subject that matches what GitHub issues for each job: the `main` branch for the push and the schedule, and pull requests for the dry run. The client and tenant IDs are not secrets, so they live in repository variables.

```yaml
# .github/workflows/governance.yml
name: governance

on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: "17 4 * * *"

permissions:
  id-token: write
  contents: read

jobs:
  reconcile:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - uses: azure/login@v3
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          allow-no-subscriptions: true
      - name: reconcile
        env:
          MODE: ${{ github.event_name == 'pull_request' && 'dry-run' || 'apply' }}
        run: |
          export AZDO_TOKEN="$(az account get-access-token \
            --resource 499b84ac-1321-427f-aa17-267ca6975798 \
            --query accessToken -o tsv)"
          npx --yes @intentius/azure-devops-warden reconcile \
            --config governance.yml \
            --org acme --token-env AZDO_TOKEN --auth bearer \
            --mode "$MODE"
```

`allow-no-subscriptions` lets the login succeed for an identity that has no access to any Azure subscription.

### A drift issue instead of a scheduled apply

To be told about drift rather than have the schedule correct it, run the scheduled job as a dry run with `--drift-issue`. One issue in the policy repository then tracks the drift. The warden updates it when the drift changes and closes it on the first run that finds the organization matching the policy ([CLI.md](CLI.md)). The job passes the workflow's own token for the issue and needs permission to write issues:

```yaml
# .github/workflows/governance-drift.yml
name: governance drift

on:
  schedule:
    - cron: "17 4 * * *"
  workflow_dispatch:

permissions:
  id-token: write
  contents: read
  issues: write

jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - uses: azure/login@v3
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          allow-no-subscriptions: true
      - name: dry run and keep the drift issue
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: |
          export AZDO_TOKEN="$(az account get-access-token \
            --resource 499b84ac-1321-427f-aa17-267ca6975798 \
            --query accessToken -o tsv)"
          npx --yes @intentius/azure-devops-warden reconcile \
            --config governance.yml \
            --org acme --token-env AZDO_TOKEN --auth bearer \
            --mode dry-run --drift-issue
```

When this job replaces the scheduled apply, drop the `schedule` trigger from the first workflow.

## Notes

The service connection and variable group cycles create a secret from `AZDO_SECRET_<NAME>` in the warden's environment ([CYCLES.md](CYCLES.md)). To have CI supply one, map it into the step that runs the apply. In Azure Pipelines that is an `env:` entry on the task, such as `AZDO_SECRET_APP_API_KEY: $(apiKey)` with `apiKey` a secret variable. In GitHub Actions it is an `env:` entry on the step that reads a repository secret.

A dry run sends only reads, so the pull request job can sign in as a second identity that holds read access alone. Give that identity its own service connection or federated credential, and keep the identity that writes for the main branch.

`--cycles` lets a job reconcile a subset, such as a frequent schedule for `branch-policies` and a daily one for everything.

`report --format md` writes what the warden holds and the settings it cannot hold, which makes a useful artifact for a scheduled job ([CLI.md](CLI.md)).

Pin the package version in the `npx` command, as `@intentius/azure-devops-warden@<version>`, so a new release cannot change what CI does before you have read it.
