import { afterEach, describe, expect, it } from "vitest";
import { operationPolling } from "./_operations.js";
import { projectsCycle as cycle, type LiveProject } from "./projects.js";
import { diffContext, fakeClient, makeBudget, orgScope, type FakeCall } from "./_testutil.js";
import type { ProjectConfig } from "../config/types.js";

const ID = "11111111-1111-4111-8111-111111111111";
const LIVE: LiveProject[] = [
  { id: ID, name: "Platform", description: "old", visibility: "private", state: "wellFormed" },
  { id: "22222222-2222-4222-8222-222222222222", name: "Other", description: "x", visibility: "public", state: "wellFormed" },
];
const OP = "33333333-3333-4333-8333-333333333333";

const scopeOf = (projects?: Record<string, ProjectConfig>) => orgScope("acme", projects === undefined ? {} : { projects });

async function plan(projects: Record<string, ProjectConfig>, live: LiveProject[] = LIVE, owned: string[] = []) {
  const scope = scopeOf(projects);
  const desired = cycle.buildDesired(scope)!;
  const client = fakeClient({ "GET _apis/projects": live });
  const budget = makeBudget();
  const l = await cycle.fetchLive({ client, scope, budget }, desired);
  return { scope, desired, client, budget, ...cycle.diff(desired, l, diffContext(scope, owned)) };
}

afterEach(() => {
  operationPolling.intervalMs = 500;
  operationPolling.timeoutMs = 120_000;
});

describe("projects cycle", () => {
  it("is declared by projects and runs once per organization", () => {
    expect(cycle.scopeKind).toBe("org");
    expect(cycle.verb).toBe("org-unit");
    expect(cycle.ownedTypes).toEqual([]);
    expect(cycle.buildDesired(scopeOf())).toBeUndefined();
    expect(cycle.buildDesired(scopeOf({ Platform: {} }))).toBeDefined();
  });

  it("plans a changed description as an update and shows no id", async () => {
    const { entries } = await plan({ Platform: { description: "new" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "update", resourceType: "project", key: "Platform", fields: [{ field: "description", before: "old", after: "new" }] });
    expect(JSON.stringify(entries[0].fields)).not.toContain(ID);
  });

  it("does not compare a description the policy leaves out", async () => {
    expect((await plan({ Platform: {} })).entries).toEqual([]);
  });

  it("plans nothing for a matching description, whatever the case of the name", async () => {
    expect((await plan({ platform: { description: "old" } })).entries).toEqual([]);
  });

  it("never deletes: undeclared projects are in no change, even when owned lists project", async () => {
    const { entries, managedCounts } = await plan({ Platform: {} }, LIVE, ["project"]);
    expect(entries).toEqual([]);
    expect(managedCounts).toEqual({});
  });

  it("reads one project and a missing one is an error naming it", async () => {
    const scope = scopeOf({ Gone: {}, AlsoGone: { previously: "Nope" } });
    const client = fakeClient({ "GET _apis/projects": LIVE });
    await expect(cycle.fetchLive({ client, scope, budget: makeBudget() }, cycle.buildDesired(scope)!)).rejects.toThrow(/Gone, AlsoGone/);
  });

  it("creates a missing project that sets create", async () => {
    const { entries } = await plan({ Fresh: { create: true, description: "d" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "create", resourceType: "project", key: "Fresh" });
    expect(entries[0].after).toEqual({ description: "d", previously: undefined });
  });

  it("plans a rename through previously as one update", async () => {
    const { entries } = await plan({ Renamed: { previously: "Platform", description: "old" } });
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("update");
    expect(entries[0].fields).toEqual([{ field: "name", before: "Platform", after: "Renamed" }]);
  });

  it("warns about a declared public project and does not plan a visibility change", async () => {
    const r = await plan({ Other: {} });
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining("project Other is public")]);
    expect((await plan({ Platform: {} })).warnings).toEqual([]);
  });

  it("fieldPath names the policy path, and previously for a rename", () => {
    const scope = scopeOf({ Platform: {} });
    const entry = { kind: "update", resourceType: "project", key: "Platform" } as never;
    expect(cycle.fieldPath(scope, entry, "description")).toBe("orgs.acme.projects.Platform.description");
    expect(cycle.fieldPath(scope, entry, "name")).toBe("orgs.acme.projects.Platform.previously");
  });

  describe("apply", () => {
    const run = async (routes: Record<string, unknown>, projects: Record<string, ProjectConfig>) => {
      const scope = scopeOf(projects);
      const client = fakeClient(routes as never);
      const budget = makeBudget();
      const desired = cycle.buildDesired(scope)!;
      const live = await cycle.fetchLive({ client, scope, budget }, desired);
      const { entries } = cycle.diff(desired, live, diffContext(scope));
      return { client, apply: () => cycle.apply({ client, scope, budget }, entries[0]) };
    };

    it("PATCHes by id and polls the operation until it succeeds", async () => {
      let polls = 0;
      operationPolling.intervalMs = 1;
      const { client, apply } = await run(
        {
          "GET _apis/projects": LIVE,
          ["PATCH _apis/projects/" + ID]: { id: OP, status: "queued" },
          ["GET _apis/operations/" + OP]: () => ({ id: OP, status: ++polls < 3 ? "inProgress" : "succeeded" }),
        },
        { Platform: { description: "new" } },
      );
      await apply();
      expect(client.writes()).toEqual([expect.objectContaining({ method: "PATCH", path: `_apis/projects/${ID}`, body: { description: "new" } })]);
      expect(polls).toBe(3);
    });

    it("creates with POST and waits for the operation", async () => {
      const { client, apply } = await run(
        { "GET _apis/projects": LIVE, "POST _apis/projects": { id: OP, status: "queued" }, ["GET _apis/operations/" + OP]: { id: OP, status: "succeeded" } },
        { Fresh: { create: true, description: "d" } },
      );
      await apply();
      const post = client.writes()[0] as FakeCall;
      expect(post.body).toMatchObject({ name: "Fresh", description: "d", capabilities: { versioncontrol: { sourceControlType: "Git" } } });
      expect(client.calls.some((c) => c.path === `_apis/operations/${OP}`)).toBe(true);
    });

    it("a failed operation is an error carrying its message", async () => {
      const { apply } = await run(
        { "GET _apis/projects": LIVE, ["PATCH _apis/projects/" + ID]: { id: OP, status: "queued" }, ["GET _apis/operations/" + OP]: { id: OP, status: "failed", resultMessage: "no" } },
        { Platform: { description: "new" } },
      );
      await expect(apply()).rejects.toThrow(/update project Platform: the operation failed: no/);
    });

    it("an operation that does not finish in time is an error", async () => {
      operationPolling.intervalMs = 1;
      operationPolling.timeoutMs = 20;
      const { apply } = await run(
        { "GET _apis/projects": LIVE, ["PATCH _apis/projects/" + ID]: { id: OP, status: "queued" }, ["GET _apis/operations/" + OP]: { id: OP, status: "inProgress" } },
        { Platform: { description: "new" } },
      );
      await expect(apply()).rejects.toThrow(/still inProgress/);
    });
  });
});
