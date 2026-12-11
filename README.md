# azure-devops-warden

azure-devops-warden keeps an Azure DevOps organization and its projects in a declared state, with guardrails and drift correction. It supports Azure DevOps Services only.

The package installs the `azure-devops-warden` command. `azure-devops-warden reconcile` reads the policy and reconciles one organization with it, as a dry run unless `--mode apply` is given; `--help` prints the usage and `--version` the version.

Start with the [Setup](SETUP.md) page for the identity and the token. The [Policy](POLICY.md) page describes the policy file, the [CLI](CLI.md) page the `reconcile` command with its flags and exit codes, and the [Cycles](CYCLES.md) page the cycles and the rules they share.
