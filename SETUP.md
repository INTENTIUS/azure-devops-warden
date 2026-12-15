# Setup

azure-devops-warden supports Azure DevOps Services. It takes an organization name, `https://dev.azure.com/{org}` or `https://{org}.visualstudio.com`, and refuses any other URL, Azure DevOps Server collections included, with exit code 2.

The warden needs Node 24 or later. It runs with `npx`, or installed:

```bash
npx @intentius/azure-devops-warden --help
npm install --global @intentius/azure-devops-warden
```

## The identity

The warden acts as one identity and takes its token from an environment variable. Two kinds of identity work:

1. A Microsoft Entra service principal (an app registration) or a managed identity, which signs in to Entra and asks for an access token for Azure DevOps. The token is passed with `--auth bearer`, the default. With workload identity federation nothing secret is stored anywhere; [CI.md](CI.md) shows it in Azure Pipelines and in GitHub Actions.
2. A personal access token (PAT) scoped to the one organization the warden governs, passed with `--auth pat`, for places where Entra sign-in is not available.

Do not use a global PAT, one that covers every organization the user can reach. Microsoft is retiring global PATs, and they carry far more access than the warden needs.

To set up a service principal or managed identity:

1. Create the identity in the Entra tenant the organization is connected to, as an app registration or a managed identity.
2. Add it on the **Users** page of **Organization settings** with **Add users**. For an app registration, enter the service principal's **Object ID** from **Enterprise applications** in Entra, not the one under **App registrations**.
3. Give it an access level. Azure Repos needs **Basic** or higher, and **Stakeholder** access does not include it.
4. Grant it the permissions in the next section for the sections your policy declares.

Adding the identity to an Entra group is not enough on its own. Azure DevOps needs every application identity added to the organization directly.

## Permissions each cycle needs

A dry run only reads, and an apply writes, so the two can run as different identities: a read-only one for pull requests and a writing one for the main branch.

The table gives the Azure DevOps permission or role each cycle's writes need, as Microsoft's documentation states them. Reads need the identity to be a member of each declared project.

| Cycle | Permission or role for its writes |
|---|---|
| `projects` | To create a project, the collection-level **Create new projects** permission or membership of **Project Collection Administrators**. To rename one, the project-level **Rename team project** permission or **Project Administrators**. To change the description, **Edit project-level information**. |
| `repos` | **Create repository** to create one, **Rename repository** to rename one, and **Edit policies** on the repository to change its default branch. |
| `pipelines` | **Create build pipeline** to create a pipeline, and **Delete or edit build pipeline** to change, rename or delete one. |
| `branch-policies`, `repo-policies` | **Edit policies** on the repository or branch, or **Project Administrators**. |
| `environments` | The **Creator** role for environments to create one. The **Administrator** role on an environment administers, manages and uses it. The **Creator**, **Administrator** and **User** roles can manage approvals and checks. |
| `service-connections` | The project-level **Creator** role for service connections to create one. |
| `variable-groups` | The **Creator** role in the library to create a group, and the **Administrator** role on a group to edit or delete it. |
| `agent-pools` | Organization administrators create and manage agent pools. The identity that creates a pool gets the **Administrator** role on it, which manages and uses the pool. |
| `agent-queues` | The project-level **Creator** role for agent pools to add a queue, and the **Administrator** role to manage it. |
| `pipeline-permissions` | Membership of **Project Administrators**, which modifying pipeline permissions requires. |

Two rows are missing on purpose. Microsoft's documentation names no permission for a project's pipeline settings, which `pipeline-settings` writes. For a service connection it describes the **Administrator** role as one that uses the connection and manages its roles, and names no separate permission for editing, sharing or deleting one.

### Token scopes

The REST reference lists the OAuth scopes each endpoint accepts. A PAT is created with the same scopes, which the PAT dialog shows by the names in the second column. Azure DevOps does not use Microsoft Entra application permissions to authorize a service principal or managed identity; its access level, groups and roles decide what it may do.

| Cycle | Reads | Writes |
|---|---|---|
| `projects` | `vso.project` (Project and team, read) | `vso.project_write` to update, `vso.project_manage` (read, write, and manage) to create |
| `repos` | `vso.code` (Code, read), `vso.project` | `vso.code_manage` (Code, read, write, and manage) |
| `pipeline-settings` | `vso.project` | `vso.project_write` (Project and team, read and write) |
| `pipelines` | `vso.build` (Build, read), `vso.code` | `vso.build_execute` (Build, read and execute) |
| `branch-policies` | `vso.code`, `vso.build` (Build, read), `vso.identity` (Identity, read) | `vso.code_write` (Code, read and write) |
| `repo-policies` | `vso.code` | `vso.code_write` |
| `environments` | `vso.environment_manage` (Environment, read and manage), `vso.build`, `vso.identity` | `vso.environment_manage`; for checks, `vso.build_execute` or `vso.pipelineresources_manage` (Pipeline resources, use and manage) |
| `service-connections` | `vso.serviceendpoint` (Service endpoints, read), `vso.project` | `vso.serviceendpoint_manage` (Service endpoints, read, query, and manage) |
| `variable-groups` | `vso.variablegroups_read` (Variable groups, read), `vso.project` | `vso.variablegroups_manage` (Variable groups, read, create, and manage) |
| `agent-pools` | `vso.agentpools` (Agent pools, read) | `vso.agentpools_manage` (Agent pools, read and manage) |
| `agent-queues` | `vso.agentpools` | `vso.agentpools_manage` |
| `pipeline-permissions` | `vso.build`, plus the read scopes of the resources it names | `vso.pipelineresources_manage` |

Some scopes include others. `vso.code_manage` includes `vso.code_write`, which includes `vso.code`, and `vso.environment_manage` includes `vso.agentpools_manage`. The operations endpoint that `projects` polls after a write lists no scope.

## A token from a workstation

Sign in with the Azure CLI, as yourself or as the service principal, and ask for a token for the Azure DevOps resource `499b84ac-1321-427f-aa17-267ca6975798`. The token is valid for about an hour.

```bash
az login
export AZDO_TOKEN="$(az account get-access-token \
  --resource 499b84ac-1321-427f-aa17-267ca6975798 \
  --query accessToken -o tsv)"
azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN --auth bearer
```

`--auth bearer` is the default and can be left out. The run is a dry run: it prints the plan and writes nothing until `--mode apply` is given.

## A personal access token for one organization

When Entra sign-in is not an option, create a PAT scoped to the one organization:

1. Sign in to `https://dev.azure.com/{org}` and choose **New Token** on the **Personal access tokens** page of **User settings**.
2. In **Organization**, pick that organization by name.
3. Set a short expiration and select only the scopes in the table above that the declared sections need.
4. Create it, copy the value once, and store it in your secret store.

Then put it in an environment variable and name that variable:

```bash
export AZDO_PAT="..."   # from your secret store
azure-devops-warden reconcile --org acme --token-env AZDO_PAT --auth pat
```

A PAT goes out as HTTP Basic authentication with an empty user name. It belongs to the person who created it and acts with their access, which is the reason to prefer a service principal or managed identity.

## Connection flags

Every command takes the same connection flags:

| Flag | Meaning |
|---|---|
| `--org <name or URL>` | The organization. Required, unless `--org-env` is given. |
| `--org-env <VAR>` | An environment variable holding the organization, in place of `--org`. |
| `--token-env <VAR>` | The environment variable holding the token. Required. |
| `--auth bearer` or `--auth pat` | `bearer` (the default) for a Microsoft Entra access token, `pat` for a personal access token. |
| `--request-budget <n>` | The most requests one run may send. The default is 1000. |

A missing `--org` or `--token-env`, a variable that is not set, or an organization URL outside Azure DevOps Services stops the warden before it sends anything, with exit code 2 and a message naming the flag.

The token is read only from the variable `--token-env` names. The warden never takes it as a flag, never prints it, and leaves it out of every error message.

## Access errors

When Azure DevOps answers with 401 or 403, or sends the request to its sign-in page (a 302 redirect or a 203 page), the warden stops with exit code 3 and one message that names the organization and says the identity is missing, expired or lacks access. Check that the token is current, that the identity is a member of the organization with an access level, and that it holds the permissions above.

## Rate limits and the request budget

Azure DevOps limits each identity's share of its throughput. The warden reads the `Retry-After` and `X-RateLimit-Remaining` headers and waits when the service asks it to, so a large run slows down instead of failing. A 5xx answer or a network error is retried up to three times.

Every request counts against the run's request budget, retries included. An organization with many projects can need more than the default of 1000. When the budget runs out the run stops and reports the work it did not reach, and its message names `--request-budget`, which raises the limit.

An access token from Microsoft Entra is valid for about an hour, and the warden does not renew it during a run. A long apply that outlives its token, or spends its budget, stops partway with exit code 3. The changes it made stay made, and the next run plans only what is left. To keep each run short, run a few cycles at a time with `--cycles`, and raise `--request-budget` for a large organization.

## Adopting an existing project

A project that already holds branch policies, service connections and variable groups needs a starting policy that describes it as it is. `dump` writes one from the live state and sends only reads:

```sh
azure-devops-warden dump --org acme --token-env AZDO_TOKEN --project Platform --out governance.yml
azure-devops-warden reconcile --org acme --token-env AZDO_TOKEN
```

The dry run that follows plans nothing, because every section matches what the project holds. From there:

1. Read the comments at the top of the file. They name each object the dump left out and say why, an enterprise managed policy being one example.
2. Cut the policy down to what you want the warden to hold. A section you remove is no longer read or changed.
3. Change a value and run a dry run to see the one change it plans.
4. Add `owned` for the types whose undeclared objects should be deleted, once the policy names everything of that type you mean to keep. The dump never writes `owned`, so until then nothing is deleted.

A `pipelines` list in the dump is the exact set of pipelines that may use the resource, and an empty list means none may. Once the policy holds it, an apply removes a permission someone grants in the portal afterwards. Before the first apply, delete the `pipelines` field of each resource whose pipeline permissions people still grant by hand; the warden then leaves those permissions alone.

Secret variables come out as `secret: true` with no value, and a service connection's credential is listed by name under `secretParameters`. The issuer and subject of a federated connection are left out, because the service assigns them. The live values stay where they are. The `AZDO_SECRET_...` variables are needed only to create a secret or to rotate one. [CLI.md](CLI.md) has the flags of `dump`, including `--format ts` for a TypeScript policy.

## A federated service connection

A service connection that uses workload identity federation and an identity you created yourself (`data.creationMode: Manual`) needs a federated credential in Microsoft Entra ID before a pipeline can use it. The service picks the credential's issuer and subject when it creates the connection, so the steps run in this order:

1. Create the identity, an app registration or a managed identity, and note its application (client) id.
2. Declare the connection with that id as `serviceprincipalid` and the tenant as `tenantid` ([POLICY.md](POLICY.md) has an example), and apply.
3. Read the issuer and subject the service assigned. The connection's edit dialog in **Project settings** shows them, and a REST read of the connection returns them as `authorization.parameters.workloadIdentityFederationIssuer` and `workloadIdentityFederationSubject`.
4. Add a federated credential to the identity with that issuer and subject and the audience `api://AzureADTokenExchange`.
5. Give the identity a role on the subscription or resource group the connection targets.

The warden does not write the federated credential or the role assignment. A dry run warns when a connection still uses the `vstoken.dev.azure.com` issuer, which retires on 2027-07-01, and when a rename would change the subject. After the service moves a connection to the Microsoft Entra issuer, or after such a rename, repeat steps 3 and 4.
