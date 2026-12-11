# End-to-end suites

There are two suites here. The hermetic one runs against a mock of Azure DevOps on localhost and is part of `just check` and CI. The live one runs the same read scenarios against a real organization, and only a person starts it.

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
| repositories | list per project and across the organization, get by id or name, create, update (`name`, `defaultBranch`, `isDisabled`), delete |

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

## The live suite

```bash
just e2e-live
```

It runs `e2e/live/*.e2e.test.ts` against the organization these variables name:

| Variable | Meaning |
|---|---|
| `AZURE_DEVOPS_WARDEN_LIVE_ORG` | the organization |
| `AZURE_DEVOPS_WARDEN_LIVE_TOKEN` | a Microsoft Entra access token, or a PAT for that organization |
| `AZURE_DEVOPS_WARDEN_LIVE_AUTH` | `bearer` (default) or `pat` |
| `AZURE_DEVOPS_WARDEN_LIVE_PROJECT` | a project to read |

Without them it skips with one line saying which to set. The recipe asks for `run` at a terminal and stops with exit code 3 otherwise (`scripts/human-gate.sh`), as the other repositories' gated suites do. The scenarios are read-only today and come from `e2e/scenarios.ts`, which the hermetic suite shares.
