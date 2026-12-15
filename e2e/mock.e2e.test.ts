/**
 * The mock and the client against each other, over real HTTP on localhost.
 * Part of the hermetic suite: `just e2e`, inside `just check`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { API_AREAS } from "../src/auth/api-versions.js";
import { createRequestBudget } from "../src/auth/budget.js";
import { clientFromConnection, createClient, projectPath, type AzureDevOpsClient } from "../src/auth/client.js";
import { AzureDevOpsApiError, AzureDevOpsAuthError } from "../src/auth/errors.js";
import { API_URL_ENV, parseConnectionFlags } from "../src/auth/options.js";
import { Secret } from "../src/auth/secret.js";
import { fakeClock } from "../src/auth/test-helpers.js";
import { MOCK_API_VERSIONS } from "./mock-azure-devops/api-versions.mjs";
import { DEFAULT_SEED, startMock, type RunningMock } from "./mock-azure-devops/server.mjs";
import { listProjects, listRepos } from "./scenarios.js";

let mock: RunningMock;

beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

function client(auth: "bearer" | "pat" = "bearer", token?: string) {
  const clock = fakeClock();
  const c = createClient({
    organization: "acme",
    auth,
    token: new Secret(token ?? (auth === "bearer" ? mock.tokens.bearer : mock.tokens.pat)),
    apiUrl: mock.url,
    clock,
    backoffMs: 10,
  });
  return { c, clock };
}

const budget = () => createRequestBudget(1000);
type Repo = { id: string; name: string; defaultBranch?: string };

async function repo(c: AzureDevOpsClient, project: string, name: string): Promise<Repo> {
  return c.get<Repo>("repositories", projectPath(project, `_apis/git/repositories/${name}`), budget());
}

describe("the mock", () => {
  it("listens on a free localhost port and answers its health probe", async () => {
    expect(mock.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(`${mock.url}/__mock/health`);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("reset returns it to the seeded state", async () => {
    const { c } = client();
    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "api", delete: true });
    await mock.control.change({ area: "projects", org: "acme", project: "Data", set: { description: "changed" } });
    expect((await listRepos(c, budget(), "Platform")).repos.map((r) => r.name)).toEqual(["web"]);
    await mock.control.reset();
    const { c: fresh } = client();
    expect((await listRepos(fresh, budget(), "Platform")).repos.map((r) => r.name)).toEqual(["api", "web"]);
    const projects = await listProjects(fresh, budget());
    expect(projects.map((p) => p.name)).toEqual(Object.keys(DEFAULT_SEED.orgs.acme.projects ?? {}));
    expect(await mock.control.log()).toHaveLength(3);
  });

  it("rejects a request without api-version, and one with a version other than the documented one, with a 400", async () => {
    const auth = { Authorization: `Bearer ${mock.tokens.bearer}` };
    const missing = await fetch(`${mock.url}/acme/_apis/projects`, { headers: auth });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { message: string }).message).toMatch(/No api-version/);
    const wrong = await fetch(`${mock.url}/acme/_apis/projects?api-version=6.0`, { headers: auth });
    expect(wrong.status).toBe(400);
    const right = await fetch(`${mock.url}/acme/_apis/projects?api-version=${MOCK_API_VERSIONS.projects}`, { headers: auth });
    expect(right.status).toBe(200);
  });

  it("catches a client whose table is wrong", async () => {
    const auth = { Authorization: `Bearer ${mock.tokens.bearer}` };
    const res = await fetch(`${mock.url}/acme/Platform/_apis/git/repositories?api-version=${MOCK_API_VERSIONS.pipelinePermissions}`, { headers: auth });
    expect(res.status).toBe(400);
  });

  it("agrees with the client's table on every area the client knows", () => {
    for (const [area, row] of Object.entries(API_AREAS)) {
      expect(MOCK_API_VERSIONS[area], `mock has no documented version for ${area}`).toBeDefined();
      expect(row.version, area).toBe(MOCK_API_VERSIONS[area]);
    }
  });

  it("rejects a missing or wrong token with a 401", async () => {
    const res = await fetch(`${mock.url}/acme/_apis/projects?api-version=${MOCK_API_VERSIONS.projects}`, { headers: { Authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });
});

describe("the client against the mock", () => {
  it("sends the api-version from its table and the mock accepts it", async () => {
    const { c } = client();
    await listRepos(c, budget(), "Platform");
    const log = await mock.control.log();
    expect(log.length).toBeGreaterThan(0);
    for (const e of log) {
      expect(e.status).toBe(200);
      expect(e.apiVersion).toBe(API_AREAS[e.area as keyof typeof API_AREAS].version);
    }
  });

  it("authenticates with a bearer token and with a PAT as Basic", async () => {
    for (const auth of ["bearer", "pat"] as const) {
      await mock.control.clearLog();
      const { c } = client(auth);
      expect((await listProjects(c, budget())).length).toBe(2);
      expect((await mock.control.log())[0].auth).toBe(auth === "bearer" ? "bearer" : "basic");
    }
  });

  it("runs with a bearer token from the environment and no PAT variable set", async () => {
    const env = { AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
    const { connection } = parseConnectionFlags(["--org", "acme", "--token-env", "AZDO_TOKEN"], env);
    const c = clientFromConnection(connection);
    expect((await listProjects(c, budget())).map((p) => p.name)).toContain("Platform");
    expect(JSON.stringify(connection)).not.toContain(mock.tokens.bearer);
  });

  it("an expired token is one error naming the organization", async () => {
    const { c } = client("bearer", "expired-token");
    const err = await listProjects(c, budget()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AzureDevOpsAuthError);
    expect((err as Error).message).toContain("'acme'");
    expect((err as Error).message).not.toContain("expired-token");
  });

  it("a sign-in page is an auth error", async () => {
    await mock.control.next({ signIn: true });
    const { c } = client();
    await expect(listProjects(c, budget())).rejects.toBeInstanceOf(AzureDevOpsAuthError);
  });

  it("waits out a 429 with Retry-After and sends the request again", async () => {
    await mock.control.next({ status: 429, retryAfter: 4, body: { message: "TF400733: The request has been canceled" } });
    const { c, clock } = client();
    expect((await listProjects(c, budget())).length).toBe(2);
    expect(clock.sleeps).toEqual([4000]);
    expect((await mock.control.log()).map((e) => e.status)).toEqual([429, 200]);
  });

  it("waits before the next request after a 200 with Retry-After", async () => {
    await mock.control.next({ status: 200, retryAfter: 2, body: { count: 0, value: [] } });
    const { c, clock } = client();
    await c.get("projects", "_apis/projects", budget());
    expect(clock.sleeps).toEqual([]);
    await c.get("projects", "_apis/projects", budget());
    expect(clock.sleeps).toEqual([2000]);
  });

  it("retries a 503 and then succeeds", async () => {
    await mock.control.next({ status: 503, count: 2 });
    const { c } = client();
    expect((await listProjects(c, budget())).length).toBe(2);
    expect((await mock.control.log()).map((e) => e.status)).toEqual([503, 503, 200]);
  });

  it("gives up after bounded 5xx retries and reports the method and path", async () => {
    await mock.control.next({ status: 500, count: 10 });
    const { c } = client();
    const err = (await listProjects(c, budget()).catch((e: unknown) => e)) as AzureDevOpsApiError;
    expect(err).toBeInstanceOf(AzureDevOpsApiError);
    expect(err.message).toContain("GET dev.azure.com/acme/_apis/projects");
    expect(err.message).not.toContain("api-version");
    expect(await mock.control.log()).toHaveLength(4);
  });

  it("follows a continuation token across three pages", async () => {
    await mock.control.seed({ orgs: { acme: { projects: { Web: {} } } } });
    await mock.control.paginate("projects", 1);
    const { c } = client();
    const all = await c.list<{ name: string }>("projects", "_apis/projects", budget(), { paging: "continuation" });
    expect(all.map((p) => p.name)).toEqual(["Platform", "Data", "Web"]);
    expect((await mock.control.log()).map((e) => e.query.continuationToken)).toEqual([undefined, "1", "2"]);
  });

  it("pages by $top and $skip across three pages, and one page is one request", async () => {
    await mock.control.seed({ orgs: { acme: { projects: { Web: {} } } } });
    const { c } = client();
    expect((await c.list("projects", "_apis/projects", budget(), { pageSize: 1 })).length).toBe(3);
    expect((await mock.control.log()).map((e) => e.query.$skip)).toEqual(["0", "1", "2", "3"]);
    await mock.control.clearLog();
    expect((await c.list("projects", "_apis/projects", budget(), { pageSize: 10 })).length).toBe(3);
    expect(await mock.control.log()).toHaveLength(1);
  });

  it("refuses to paginate an area whose list documents no continuation token", async () => {
    await expect(mock.control.paginate("repositories", 1)).rejects.toThrow(/documents no continuation token/);
  });

  it("the request log shows a read-only pass sent no write", async () => {
    const { c } = client();
    await listRepos(c, budget(), "Platform");
    await listRepos(c, budget(), "Data");
    const log = await mock.control.log();
    expect(log.filter((e) => e.method !== "GET")).toEqual([]);
    expect(JSON.stringify(log)).not.toContain(mock.tokens.bearer);
  });

  it("drift: seed, apply, change behind the client's back, read, apply, read", async () => {
    const { c } = client();
    const want = "refs/heads/trunk";
    const target = await repo(c, "Platform", "api");

    // apply
    await c.send("PATCH", "repositories", projectPath("Platform", `_apis/git/repositories/${target.id}`), { defaultBranch: want }, budget());
    expect((await repo(c, "Platform", "api")).defaultBranch).toBe(want);

    // out-of-band change
    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "api", set: { defaultBranch: "refs/heads/main" } });
    await mock.control.clearLog();

    // dry run: reads only, sees the drift
    expect((await repo(c, "Platform", "api")).defaultBranch).toBe("refs/heads/main");
    expect((await mock.control.log()).every((e) => e.method === "GET")).toBe(true);

    // apply again, then the read is converged
    await c.send("PATCH", "repositories", projectPath("Platform", `_apis/git/repositories/${target.id}`), { defaultBranch: want }, budget());
    expect((await repo(c, "Platform", "api")).defaultBranch).toBe(want);
    expect((await mock.control.log()).filter((e) => e.method === "PATCH")).toHaveLength(1);
  });

  it("a spent request budget stops the client and names --request-budget", async () => {
    const { c } = client();
    const b = createRequestBudget(1);
    await c.get("projects", "_apis/projects", b);
    await expect(c.get("projects", "_apis/projects", b)).rejects.toThrow(/--request-budget/);
    expect(await mock.control.log()).toHaveLength(1);
  });
});

describe("the mock's pushes route", () => {
  const ZERO = "0".repeat(40);
  const push = (ref: string, oldObjectId: string) => ({
    refUpdates: [{ name: ref, oldObjectId }],
    commits: [{ comment: "Initial commit", changes: [{ changeType: "add", item: { path: "/README.md" }, newContent: { content: "x", contentType: "rawtext" } }] }],
  });

  it("the first push to an empty repository answers as the reference does and makes the branch the default; a second with the zero id is refused", async () => {
    const { c } = client();
    const base = projectPath("Platform", "_apis/git/repositories");
    const made = await c.send<Repo>("POST", "repositories", base, { name: "fresh", project: { id: (await c.projectId("Platform", budget())) } }, budget());
    expect(made.defaultBranch).toBeUndefined();
    const out = await c.send<{ commits: Array<{ commitId: string; parents: string[] }>; refUpdates: Array<{ repositoryId: string; name: string; oldObjectId: string; newObjectId: string }>; pushId: number }>(
      "POST", "pushes", `${base}/${made.id}/pushes`, push("refs/heads/main", ZERO), budget(),
    );
    expect(out.pushId).toBeGreaterThan(0);
    expect(out.commits[0].parents).toEqual([]);
    expect(out.refUpdates[0]).toMatchObject({ repositoryId: made.id, name: "refs/heads/main", oldObjectId: ZERO, newObjectId: out.commits[0].commitId });
    expect((await repo(c, "Platform", "fresh")).defaultBranch).toBe("refs/heads/main");
    await expect(c.send("POST", "pushes", `${base}/${made.id}/pushes`, push("refs/heads/main", ZERO), budget())).rejects.toThrow(/409|already been updated/);
  });
});
