# Cycles

A cycle reconciles one section of the policy in one kind of scope. `reconcile` runs the cycles in the order of the table below, each once per scope that declares its section. To run a subset, give their names to `--cycles`, described in [CLI.md](CLI.md).

No cycle is registered in this release. `reconcile` checks the flags and the policy and then sends no request. The rules below are what every cycle follows.

## The table

| Cycle | Scope | Verb | API area | API status | `owned` names it deletes | Terraform provider resources |
|---|---|---|---|---|---|---|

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
