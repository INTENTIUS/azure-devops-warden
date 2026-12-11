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

    it("creates with the project id, then sets the declared fields on the new repository", async () => {
      const routes = {
        [`GET ${LIST}`]: LIVE,
        "GET _apis/projects": [{ id: PID, name: "Platform" }],
        [`POST ${LIST}`]: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", name: "docs" },
      };
      const { client, scope, entries } = await plan({ repos: { docs: { defaultBranch: "main", archived: true } } }, routes);
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      const w = client.writes();
      expect(w[0]).toMatchObject({ method: "POST", path: LIST, body: { name: "docs", project: { id: PID } } });
      // `archived` goes first and alone: the service refuses a default branch a new repository does not have.
      expect(w[1]).toMatchObject({ method: "PATCH", path: `${LIST}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`, body: { isDisabled: true } });
      expect(w[2]).toMatchObject({ method: "PATCH", path: `${LIST}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`, body: { defaultBranch: "refs/heads/main" } });
      expect(w).toHaveLength(3);
    });

    it("a create with no fields to set sends one request", async () => {
      const { client, scope, entries } = await plan({ repos: { docs: {} } }, { [`GET ${LIST}`]: [], "GET _apis/projects": [{ id: PID, name: "Platform" }], [`POST ${LIST}`]: { id: API } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toHaveLength(1);
    });
  });
});
