# End-to-end suites

There are two suites here. The hermetic one runs against a mock of Azure DevOps on localhost and is part of `just check` and CI. The live one runs the cycle scenarios against a real throwaway organization, and only a person starts it.

## The hermetic suite

```bash
just e2e        # builds, then runs e2e/*.e2e.test.ts against the mock
```

Each test file starts the mock on a free port with `startMock()` from `mock-azure-devops/server.mjs` and closes it afterwards. Nothing leaves localhost. `mock.e2e.test.ts` drives the client against the mock. `warden.e2e.test.ts` drives `reconcile` with `AZURE_DEVOPS_WARDEN_API_URL` pointing at the mock, which the client accepts only for a localhost URL: through the built CLI (`dist/cli.js`) for the registered cycles, and in-process with the test-only cycle in `test-cycle.ts` for runs that need a cycle to send requests. `published-types.e2e.test.ts` typechecks a policy against the built declarations in `dist/types`.

To poke at the mock by hand, run it on its own: `node e2e/mock-azure-devops/server.mjs` listens on port 8189 (or `PORT`) and prints the bearer token and PAT it accepts.

## What the mock follows

The mock follows the documented API, the Azure DevOps REST reference at api-version 7.1, and not the observed behaviour of the service. Response shapes, paths and parameters come from the reference pages. Where the reference is silent the mock picks the plain reading and says so in the area module. The `x-ms-continuationtoken` header is one such case: the list pages document a `continuationToken` parameter but not the header that carries it.

It keeps its own table of api-versions (`mock-azure-devops/api-versions.mjs`), copied from the reference apart from the client's table, and answers a request with no `api-version`, or with a different one, with a 400. A wrong row in the client's table fails a test instead of agreeing with itself.

## What the mock covers

Organizations, then the areas in `mock-azure-devops/areas/`:

| Area | Endpoints |
|---|---|
| projects | `GET _apis/projects` (with `$top`, `$skip`, `continuationToken`, `stateFilter`), `GET _apis/projects/{projectId}` |
| repositories | list per project and across the organization, get by id or name, create, update (`name`, `defaultBranch`, `isDisabled`), delete, push, list refs, and create or delete branches. An update to a default branch the repository does not have is a 404 (`TF401020`). |

Auth is a bearer token or a PAT sent as Basic with an empty user, checked against the mock's own tokens; anything else is a 401.

The control path, `/__mock/...`, needs no auth and is what a test uses to set the scene:

| Call | What it does |
|---|---|
| `GET /__mock/health` | liveness |
| `POST /__mock/reset` | back to the default seed, or to the seed in the body; clears the log, queued answers and paging |
| `POST /__mock/seed` | add organizations, projects and repositories |
| `POST /__mock/change` | an out-of-band change, made behind the warden's back, by the area named in `area` |
| `POST /__mock/next` | answer the next request (or the next `count`, optionally only for a `method` or `path`) with a given status, `retryAfter`, headers or body; `signIn: true` gives a 203 with a sign-in page |
| `POST /__mock/paginate` | serve an area's lists `pageSize` items at a time with a continuation token |
| `GET /__mock/log`, `DELETE /__mock/log` | the request log (method, path, query, api-version, auth scheme, status, body), and clearing it |

The log never holds a token. A test asserts that a dry run sent no write by checking the log for anything but `GET`.

A drift scenario reads as its steps: seed, apply, `change` behind the warden's back, dry-run, apply, dry-run.

## What the mock does not cover

Everything outside the two areas above, until a cycle adds it: build general settings, policy configurations and types, service endpoints, pipeline permissions, environments and checks, variable groups, agent pools and queues. Project create, update and delete are asynchronous operations in the reference and are not in the mock yet. The other hosts (`vssps`, `auditservice`, `extmgmt`) are served from the same port, since their paths do not collide.

It does not model rate limits, throughput units or permissions inside an organization. A test that needs a 429, a 403 or a 5xx queues one with `/__mock/next`.

## Adding an area

A cycle adds its endpoints by writing one module in `mock-azure-devops/areas/` on the shape described in `areas/index.mjs` (`init`, `seed`, `change`, `routes`), listing it in `AREAS`, and adding the area's api-version from the reference page to `api-versions.mjs`. The client adds the same area as one row in `src/auth/api-versions.ts`.

## The cycle scenarios

`scenarios.ts` holds one set of scenarios for the seven cycles the epic names: pipeline settings, branch policies, service connections, pipeline permissions, environments with their checks, variable groups and agent queues. Four repository scenarios come with them: a default branch on an empty repository, one on a branch that exists, a new repository declared with `initialize`, and a new one with a default branch and no `initialize`. Each declares a policy, then:

1. a dry run shows the plan and writes nothing;
2. an apply makes it;
3. a second dry run says "no changes";
4. an out-of-band change is made with a plain REST call, and a dry run shows it as drift;
5. the next apply corrects it and a last dry run is empty;
6. for the types a scenario creates, an apply with the type in `owned` deletes the object, and a REST read shows it gone.

The scenarios take a `Target` (organization, project, name prefix, base URL, credentials, fixtures) and run the built CLI (`dist/cli.js`). `scenarios.e2e.test.ts` runs them against the mock as part of `just e2e`; `live/live.e2e.test.ts` runs the same code against a real organization.

## The live suite

A person starts it:

```bash
just e2e-live
```

The recipe asks for `run` at a terminal and stops with exit code 3 otherwise (`scripts/human-gate.sh`), as the other repositories' gated suites do. It builds, then runs `e2e/live/*.e2e.test.ts` against the organization these variables name:

| Variable | Meaning |
|---|---|
| `AZURE_DEVOPS_WARDEN_LIVE_ORG` | the organization, a throwaway one |
| `AZURE_DEVOPS_WARDEN_LIVE_TOKEN` | a Microsoft Entra access token, or a PAT for that organization |
| `AZURE_DEVOPS_WARDEN_LIVE_AUTH` | `bearer` (default) or `pat` |
| `AZURE_DEVOPS_WARDEN_LIVE_PROJECT` | the throwaway project every object is created in |

Without the organization, token and project it skips with one line saying which to set. `AZURE_DEVOPS_WARDEN_API_URL` must be unset.

### Permissions the identity needs

- Project Administrator in the named project: pipeline general settings, policy configurations, repositories, build definitions, environments, service connections, variable groups, agent queues and pipeline permissions are all written there.
- The organization-level permission to create and delete agent pools.
- For a PAT: scopes for Code (full), Build (read and execute), Service Connections (read, query and manage), Variable Groups (read, create and manage), Environment (read and manage), Agent Pools (read and manage) and Project and Team (read).

### What it creates and deletes

The suite starts only if the project exists under exactly the name in the variable and holds no policy configuration. Every object it creates is named `adw-<six hex digits>-...`, with a new prefix each run, and the cleanup deletes by that prefix and nothing else. Before an apply that can delete a service connection, variable group, environment or agent queue, it lists the project's objects of that type and stops if any lacks the prefix (a queue of a hosted or auto-provisioned pool is not counted: the cycle never removes those). Policy configurations carry no name, so the suite refuses a project that already has any.

Created and deleted in the project: one repository with a commit on `main` and one YAML pipeline, one empty repository, one repository with a commit on `main` and a branch `trunk`, three branch policy configurations (one project-wide), a service connection, a variable group with a secret variable, an environment with a business hours check, agent queues, and the pipeline permissions on a second set of a service connection, environment, variable group, queue and the repository. Created and deleted in the organization: two agent pools. A deleted repository stays in the project's recycle bin. The pipeline settings scenario needs a setting the organization does not hold. It tries `statusBadgesArePrivate` and then `publishPipelineMetadata`, flipping each and setting it back, and uses the first that changes. It sets that one back at the end, and the cleanup sets both to their values at the start.

The secret values are `adw-<run>-...-secret-value` strings of the suite's own, passed through `AZDO_SECRET_*` variables and never printed.

### What the run settles

Each is an assertion in the suite. The first run against a real organization settled the points below, and the mock now behaves the same way.

- Policy types are found in `policy/types` by display name.
- A default-branch policy scope needs `refName: null`. Without the property the service refuses the configuration (`TF402457`). It stores the match kind as `DefaultBranch`.
- A check's `timeout` is stored as declared.
- A merge strategy configuration stores only the merge types that are allowed. One written as `false` is read back unset, and the warden reads that as `false`.
- Variable groups and service connections keep their description on each project reference. A top-level `description` in a write does not change it. The variable group list returns the references as null, and a read by id carries them.
- The variable group PUT the warden sends, with a null secret, leaves the variable secret. The service never returns the value, so only that is read back.
- A variable group with no variable is refused.
- The service answers all five `resourceType` values of pipeline permissions.
- A default branch must exist. On an existing empty repository the service refuses it with a 404 naming the ref (`TF401020`), and the CLI exits 3. On a branch that exists it is set. A new repository declared with `initialize` gets its first commit and its default branch in one apply, and one declared without it is created with a warning and no default branch.
- An organization-level setting can hold a project's pipeline setting, so the pipeline settings scenario uses one the project lets change.
- A read can return the old values for a second or two after a write. The live suite waits three seconds after each write, and the warden checks a pipeline settings write against the settings the write answers with.
- The environment delete route removes the environment.
- A bad token is sent to sign in: a redirect (302) to the `_signin` page, or a 203 with the sign-in page. With redirects suppressed it gets a 401. The CLI exits 3 naming the organization.

Not covered: approval and task checks (they need an approver identity and a task definition id of the organization).
