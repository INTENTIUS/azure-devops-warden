import { describe, expect, it } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { ProjectConfig } from "../config/types.js";
import { formatPlanLine, entryLines } from "../reconcile/plan.js";
import { branchRef, reposCycle as cycle } from "./repos.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer } from "./_testutil.js";

const API = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OLD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LIST = "Platform/_apis/git/repositories";

const LIVE = [
  { id: API, name: "api", defaultBranch: "refs/heads/trunk", isDisabled: false },
  { id: OLD, name: "legacy", defaultBranch: "refs/heads/main", isDisabled: false },
];

const scopeOf = (config: ProjectConfig) => projectScope("Platform", config);

async function plan(config: ProjectConfig, routes: Record<string, FakeAnswer> = { [`GET ${LIST}`]: LIVE }, owned: string[] = []) {
  const scope = scopeOf(config);
  const client = fakeClient(routes);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, desired, ...cycle.diff(desired, live, diffContext(scope, owned)) };
}

describe("repos cycle", () => {
  it("is declared by repos and normalises the default branch", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.verb).toBe("org-unit");
    expect(cycle.buildDesired(scopeOf({}))).toBeUndefined();
    expect(cycle.buildDesired(scopeOf({ repos: { api: { defaultBranch: "main" } } }))).toEqual({ api: { previously: undefined, defaultBranch: "refs/heads/main", archived: undefined } });
    expect(branchRef("refs/heads/x")).toBe("refs/heads/x");
  });

  it("plans defaultBranch as refs/heads/main and archived, without ids", async () => {
    const { entries } = await plan({ repos: { api: { defaultBranch: "main", archived: true } } });
    expect(entries).toHaveLength(1);
    expect(entries[0].fields).toEqual([
      { field: "defaultBranch", before: "refs/heads/trunk", after: "refs/heads/main" },
      { field: "archived", before: false, after: true },
    ]);
    const lines = entries.flatMap((e) => entryLines("project:acme/Platform", "repos", e, () => undefined, undefined)).map(formatPlanLine);
    expect(lines.join("\n")).not.toContain(API);
  });

  it("does not compare fields the policy leaves out", async () => {
    expect((await plan({ repos: { api: {} } })).entries).toEqual([]);
    expect((await plan({ repos: { api: { defaultBranch: "refs/heads/trunk", archived: false } } })).entries).toEqual([]);
  });

  it("creates a missing repository and never deletes an undeclared one, owned or not", async () => {
    const r = await plan({ repos: { api: {}, docs: { defaultBranch: "main" } } }, undefined, ["repo"]);
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create docs"]);
    expect(r.managedCounts).toEqual({});
  });

  it("plans previously as one rename", async () => {
    const { entries } = await plan({ repos: { current: { previously: "legacy" } } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "update", key: "current", fields: [{ field: "name", before: "legacy", after: "current" }] });
  });

  it("reads under the former project name before a project rename, and errors for an absent project", async () => {
    const notFound = new AzureDevOpsApiError("404", 404, "GET", LIST);
    const renamed = projectScope("Platform", { previously: "Old", repos: { api: {} } });
    const client = fakeClient({ [`GET ${LIST}`]: notFound, "GET Old/_apis/git/repositories": LIVE });
    const live = await cycle.fetchLive({ client, scope: renamed, budget: makeBudget() }, cycle.buildDesired(renamed)!);
    expect(live.get("api")?.id).toBe(API);
    await expect(plan({ repos: { api: {} } }, { [`GET ${LIST}`]: notFound })).rejects.toThrow(/project 'Platform' was not found/);
    expect((await plan({ create: true, repos: { api: {} } }, { [`GET ${LIST}`]: notFound })).entries.map((e) => e.kind)).toEqual(["create"]);
  });

  it("fieldPath gives the policy path", () => {
    const e = { kind: "update", resourceType: "repo", key: "api" } as never;
    expect(cycle.fieldPath(scopeOf({}), e, "defaultBranch")).toBe("orgs.acme.projects.Platform.repos.api.defaultBranch");
    expect(cycle.fieldPath(scopeOf({}), e, "name")).toBe("orgs.acme.projects.Platform.repos.api.previously");
  });

  describe("apply", () => {
    it("PATCHes an update by id, sending isDisabled for archived", async () => {
      const { client, scope, entries } = await plan({ repos: { api: { defaultBranch: "main", archived: true } } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toEqual([expect.objectContaining({ method: "PATCH", path: `${LIST}/${API}`, body: { defaultBranch: "refs/heads/main", isDisabled: true } })]);
    });

    it("creates with the project id, then disables it, and sends no default branch for a repository with no branch", async () => {
      const routes = {
        [`GET ${LIST}`]: LIVE,
        "GET _apis/projects": [{ id: PID, name: "Platform" }],
        [`POST ${LIST}`]: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "docs" },
      };
      const { client, scope, entries } = await plan({ repos: { docs: { defaultBranch: "main", archived: true } } }, routes);
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      const w = client.writes();
      expect(w[0]).toMatchObject({ method: "POST", path: LIST, body: { name: "docs", project: { id: PID } } });
      expect(w[1]).toMatchObject({ method: "PATCH", path: `${LIST}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`, body: { isDisabled: true } });
      // No default branch: the repository has no branch, and the plan has already said so.
      expect(w).toHaveLength(2);
    });

    describe("initialize", () => {
      const NEW = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const routes = (now: unknown): Record<string, FakeAnswer> => ({
        [`GET ${LIST}`]: LIVE,
        "GET _apis/projects": [{ id: PID, name: "Platform" }],
        [`POST ${LIST}`]: { id: NEW, name: "docs" },
        [`POST ${LIST}/${NEW}/pushes`]: { refUpdates: [{ name: "refs/heads/main", newObjectId: "e".repeat(40) }] },
        [`GET ${LIST}/${NEW}`]: now,
      });

      it("buildDesired carries initialize only when true", () => {
        expect(cycle.buildDesired(scopeOf({ repos: { a: { defaultBranch: "main", initialize: true }, b: { initialize: false } } }))).toMatchObject({ a: { initialize: true }, b: { initialize: undefined } });
      });

      it("creates, pushes one commit with the zero old object id, then reads the repository", async () => {
        const { client, scope, entries } = await plan({ repos: { docs: { defaultBranch: "main", initialize: true } } }, routes({ id: NEW, name: "docs", defaultBranch: "refs/heads/main" }));
        await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
        const w = client.writes();
        expect(w).toHaveLength(2);
        expect(w[0]).toMatchObject({ method: "POST", path: LIST });
        expect(w[1]).toMatchObject({ method: "POST", area: "pushes", path: `${LIST}/${NEW}/pushes` });
        expect(w[1].body).toEqual({
          refUpdates: [{ name: "refs/heads/main", oldObjectId: "0".repeat(40) }],
          commits: [{ comment: "Initial commit", changes: [{ changeType: "add", item: { path: "/README.md" }, newContent: { content: "# docs\n", contentType: "rawtext" } }] }],
        });
      });

      it("sets the default branch afterwards when the service did not make the first branch the default", async () => {
        const { client, scope, entries } = await plan({ repos: { docs: { defaultBranch: "main", initialize: true } } }, routes({ id: NEW, name: "docs" }));
        await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
        expect(client.writes().map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${LIST}`, `POST ${LIST}/${NEW}/pushes`, `PATCH ${LIST}/${NEW}`]);
        expect(client.writes()[2].body).toEqual({ defaultBranch: "refs/heads/main" });
      });

      it("archives last, after the push and the default branch", async () => {
        const { client, scope, entries } = await plan({ repos: { docs: { defaultBranch: "main", initialize: true, archived: true } } }, routes({ id: NEW, name: "docs" }));
        await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
        expect(client.writes().map((c) => c.body)).toEqual([expect.anything(), expect.anything(), { defaultBranch: "refs/heads/main" }, { isDisabled: true }]);
      });

      it("never pushes for a repository that exists, even when it declares initialize", async () => {
        const { client, scope, entries } = await plan({ repos: { api: { defaultBranch: "main", initialize: true } } });
        expect(entries.map((e) => e.kind)).toEqual(["update"]);
        await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
        expect(client.writes().map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH ${LIST}/${API}`]);
        expect((await plan({ repos: { api: { defaultBranch: "trunk", initialize: true } } })).entries).toEqual([]);
      });

      it("a repository declaring only initialize pushes nothing", async () => {
        const { client, scope, entries } = await plan({ repos: { docs: { initialize: true } } }, routes({}));
        await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
        expect(client.writes()).toHaveLength(1);
      });
    });

    it("a new repository with a default branch and no initialize sends no default branch, and the plan says to push first", async () => {
      const routes = { [`GET ${LIST}`]: LIVE, "GET _apis/projects": [{ id: PID, name: "Platform" }], [`POST ${LIST}`]: { id: API } };
      const r = await plan({ repos: { docs: { defaultBranch: "main" } } }, routes);
      expect(r.warnings).toEqual([expect.stringContaining("repo docs is new and declares defaultBranch refs/heads/main")]);
      expect(r.warnings?.[0]).toContain("push it first, or declare initialize: true");
      await cycle.apply({ client: r.client, scope: r.scope, budget: makeBudget() }, r.entries[0]);
      expect(r.client.writes()).toHaveLength(1);
      expect((await plan({ repos: { docs: { defaultBranch: "main", initialize: true } } }, routes)).warnings).toEqual([]);
      expect((await plan({ repos: { docs: {} } }, routes)).warnings).toEqual([]);
    });

    it("a create with no fields to set sends one request", async () => {
      const { client, scope, entries } = await plan({ repos: { docs: {} } }, { [`GET ${LIST}`]: [], "GET _apis/projects": [{ id: PID, name: "Platform" }], [`POST ${LIST}`]: { id: API } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toHaveLength(1);
    });
  });
});
