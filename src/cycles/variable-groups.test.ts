import { afterEach, describe, expect, it } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { ProjectConfig } from "../config/types.js";
import { entryLines, formatPlanLine } from "../reconcile/plan.js";
import { variableGroupsCycle as cycle, secretEnvName } from "./variable-groups.js";
import { variableGroupId } from "./_variable-groups.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer } from "./_testutil.js";

const LIST = "Platform/_apis/distributedtask/variablegroups";
const WRITE = "_apis/distributedtask/variablegroups";
const PID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SECRET_VALUE = "s3cr3t-value-do-not-print";

const ref = (id: string, name: string) => ({ name: "g", projectReference: { id, name } });
const GROUP = {
  id: 7,
  type: "Vsts",
  name: "shared",
  description: "old",
  variables: {
    plain: { value: "1" },
    keep: { value: "k", isReadOnly: true },
    token: { value: null, isSecret: true },
    extra: { value: null, isSecret: true },
  },
  variableGroupProjectReferences: [ref(PID, "Platform")],
};
const KV = { id: 9, type: "AzureKeyVault", name: "vault", description: "", variables: { a: { value: null, isSecret: true } }, variableGroupProjectReferences: [ref(PID, "Platform")] };

const scopeOf = (config: ProjectConfig) => projectScope("Platform", config);
const routes = (extra: Record<string, FakeAnswer> = {}): Record<string, FakeAnswer> => ({
  [`GET ${LIST}`]: [GROUP, KV],
  [`GET ${LIST}/7`]: GROUP,
  "GET _apis/projects": [
    { id: PID, name: "Platform" },
    { id: OTHER, name: "Data" },
  ],
  ...extra,
});

async function plan(config: ProjectConfig, r: Record<string, FakeAnswer> = routes(), owned: string[] = []) {
  const scope = scopeOf(config);
  const client = fakeClient(r);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, desired, ...cycle.diff(desired, live, diffContext(scope, owned)) };
}

const lines = (p: Awaited<ReturnType<typeof plan>>) =>
  p.entries.flatMap((e) => entryLines("project:acme/Platform", "variable-groups", e, (f) => cycle.fieldPath(p.scope, e, f), undefined)).map(formatPlanLine);

afterEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("AZDO_SECRET_")) delete process.env[k];
});

describe("variable-groups cycle", () => {
  it("is declared by variableGroups, owns variable-group and variable, and has the secret-material verb", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.verb).toBe("secret-material");
    expect([...cycle.ownedTypes]).toEqual(["variable-group", "variable"]);
    expect(cycle.buildDesired(scopeOf({}))).toBeUndefined();
    expect(secretEnvName("my group", "api-token")).toBe("AZDO_SECRET_MY_GROUP_API_TOKEN");
  });

  it("refuses a secret variable that carries a value in the policy", () => {
    expect(() => cycle.buildDesired(scopeOf({ variableGroups: { shared: { variables: { token: { secret: true, value: SECRET_VALUE } } } } }))).toThrow(/AZDO_SECRET_SHARED_TOKEN/);
    try {
      cycle.buildDesired(scopeOf({ variableGroups: { shared: { variables: { token: { secret: true, value: SECRET_VALUE } } } } }));
    } catch (e) {
      expect(String(e)).not.toContain(SECRET_VALUE);
    }
  });

  it("reads under the project and diffs the description and plain variables in full", async () => {
    const p = await plan({ variableGroups: { shared: { description: "new", variables: { plain: { value: "2" }, keep: { value: "k", isReadOnly: false }, fresh: { value: "f", isReadOnly: true } } } } });
    expect(lines(p)).toEqual([
      'project:acme/Platform variable-groups: update variable-group shared description: "old" -> "new"',
      'project:acme/Platform variable-groups: update variable shared/plain value: "1" -> "2"',
      "project:acme/Platform variable-groups: update variable shared/keep isReadOnly: true -> false",
      'project:acme/Platform variable-groups: create variable shared/fresh value: "f"',
      "project:acme/Platform variable-groups: create variable shared/fresh isReadOnly: true",
    ]);
    expect(p.client.writes()).toEqual([]);
  });

  it("does not compare fields the policy leaves out", async () => {
    expect((await plan({ variableGroups: { shared: {} } })).entries).toEqual([]);
    expect((await plan({ variableGroups: { shared: { variables: { plain: {} } } } })).entries).toEqual([]);
    // No `variables` at all: nothing in the group is deleted even when owned.
    expect((await plan({ variableGroups: { shared: { description: "old" } } }, routes(), ["variable"])).entries).toEqual([]);
  });

  it("reconciles a secret variable by presence: no value in the group, no plan line, and no environment variable needed", async () => {
    const p = await plan({ variableGroups: { shared: { variables: { token: { secret: true } } } } });
    expect(p.entries).toEqual([]);
  });

  it("plans a missing secret variable as a create that carries no value", async () => {
    const p = await plan({ variableGroups: { shared: { variables: { fresh: { secret: true } } } } });
    expect(lines(p)).toEqual(["project:acme/Platform variable-groups: create variable shared/fresh secret: true"]);
  });

  it("says when a live variable is secret and the policy declares it plain, and the reverse, without printing a secret", async () => {
    process.env.AZDO_SECRET_SHARED_PLAIN = SECRET_VALUE;
    const p = await plan({ variableGroups: { shared: { variables: { token: { value: "now-plain" }, plain: { secret: true } } } } });
    const text = lines(p).join("\n");
    expect(text).toContain("update variable shared/token secret: true -> false");
    expect(text).toContain('update variable shared/token value: <unset> -> "now-plain"');
    expect(text).toContain("update variable shared/plain secret: false -> true");
    expect(text).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(p.entries)).not.toContain(SECRET_VALUE);
  });

  it("reports a Key Vault linked group as a warning and plans nothing for it, owned or not", async () => {
    const p = await plan({ variableGroups: { shared: {}, vault: { description: "x", variables: { a: { value: "1" } } } } }, routes(), ["variable-group"]);
    expect(p.entries).toEqual([]);
    expect(p.warnings).toHaveLength(1);
    expect(p.warnings!.join("\n")).toMatch(/variable group 'vault' has type 'AzureKeyVault'.*declared but not reconciled/);
  });

  describe("deletes", () => {
    it("removes a live variable the policy does not declare only when owned lists variable", async () => {
      const cfg = { variableGroups: { shared: { variables: { plain: { value: "1" } } } } };
      expect((await plan(cfg)).entries).toEqual([]);
      const owned = await plan(cfg, routes(), ["variable"]);
      expect(owned.entries.map((e) => `${e.kind} ${e.resourceType} ${e.key}`)).toEqual(["delete variable shared/keep", "delete variable shared/token", "delete variable shared/extra"]);
      expect(owned.managedCounts).toEqual({ "variable-group": 1, variable: 4 });
    });

    it("removes an undeclared group only when owned lists variable-group, and never a Key Vault one", async () => {
      const cfg = { variableGroups: { other: { variables: { a: { value: "1" } } } } };
      expect((await plan(cfg)).entries.map((e) => e.kind)).toEqual(["create"]);
      const owned = await plan(cfg, routes(), ["variable-group"]);
      expect(owned.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create other", "delete shared"]);
    });

    it("sends projectIds with the group delete", async () => {
      const p = await plan({ variableGroups: { x: { variables: { a: { value: "1" } } } } }, routes(), ["variable-group"]);
      const del = p.entries.find((e) => e.kind === "delete")!;
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, del);
      expect(p.client.writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `${WRITE}/7`, query: { projectIds: PID } })]);
    });
  });

  describe("apply", () => {
    it("update is a whole-group PUT: an undeclared live variable survives, a secret one included, and nothing is read from the environment", async () => {
      const p = await plan({ variableGroups: { shared: { variables: { plain: { value: "2" } } } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      const w = p.client.writes();
      expect(w).toHaveLength(1);
      expect(w[0]).toMatchObject({ method: "PUT", path: `${WRITE}/7` });
      expect(w[0].body).toMatchObject({
        name: "shared",
        description: "old",
        type: "Vsts",
        variables: {
          plain: { value: "2" },
          keep: { value: "k", isReadOnly: true },
          token: { value: null, isSecret: true },
          extra: { value: null, isSecret: true },
        },
        variableGroupProjectReferences: [{ projectReference: { id: PID, name: "Platform" } }],
      });
    });

    it("a group update changes the description and keeps every variable", async () => {
      const p = await plan({ variableGroups: { shared: { description: "new" } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      const body = p.client.writes()[0].body as { description: string; variables: Record<string, unknown> };
      expect(body.description).toBe("new");
      expect(Object.keys(body.variables)).toEqual(["plain", "keep", "token", "extra"]);
    });

    it("a description change is sent on every project reference, where the service keeps it", async () => {
      const p = await plan({ variableGroups: { shared: { description: "new", sharedWith: ["Data"] } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      const refs = (p.client.writes()[0].body as { variableGroupProjectReferences: Array<{ description?: string; projectReference: { id: string } }> }).variableGroupProjectReferences;
      expect(refs.map((r) => [r.projectReference.id, r.description])).toEqual([
        [PID, "new"],
        [OTHER, "new"],
      ]);
    });

    it("a variable write sends the live description back on each reference", async () => {
      const p = await plan({ variableGroups: { shared: { variables: { plain: { value: "2" } } } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      expect(p.client.writes()[0].body).toMatchObject({ variableGroupProjectReferences: [{ description: "old", projectReference: { id: PID } }] });
    });

    it("creates a group with its variables, reading each secret from AZDO_SECRET_<GROUP>_<NAME>, and shares it", async () => {
      process.env.AZDO_SECRET_NEWGRP_KEY = SECRET_VALUE;
      const p = await plan({ variableGroups: { newgrp: { description: "d", sharedWith: ["Data", "Platform"], variables: { a: { value: "1" }, key: { secret: true, isReadOnly: true } } } } });
      expect(lines(p).join("\n")).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(p.entries)).not.toContain(SECRET_VALUE);
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      expect(p.client.writes()[0]).toMatchObject({
        method: "POST",
        path: WRITE,
        body: {
          name: "newgrp",
          description: "d",
          type: "Vsts",
          variables: { a: { value: "1" }, key: { value: SECRET_VALUE, isSecret: true, isReadOnly: true } },
          variableGroupProjectReferences: [{ projectReference: { id: PID, name: "Platform" } }, { projectReference: { id: OTHER, name: "Data" } }],
        },
      });
    });

    it("a create with a missing secret is a failed change naming the variable and the environment variable, and writes nothing", async () => {
      const p = await plan({ variableGroups: { newgrp: { variables: { a: { value: "1" }, key: { secret: true } } } } });
      await expect(cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0])).rejects.toThrow(/newgrp\/key.*AZDO_SECRET_NEWGRP_KEY/);
      expect(p.client.writes()).toEqual([]);
    });

    it("creates a secret variable in an existing group from the environment and sends the others back unchanged", async () => {
      process.env.AZDO_SECRET_SHARED_FRESH = SECRET_VALUE;
      const p = await plan({ variableGroups: { shared: { variables: { fresh: { secret: true } } } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      const w = p.client.writes();
      expect(w[0].body).toMatchObject({ variables: { fresh: { value: SECRET_VALUE, isSecret: true }, token: { value: null, isSecret: true }, extra: { value: null, isSecret: true }, plain: { value: "1" } } });
    });

    it("an existing secret is never rewritten unless rotate is declared", async () => {
      process.env.AZDO_SECRET_SHARED_TOKEN = SECRET_VALUE;
      const same = await plan({ variableGroups: { shared: { variables: { token: { secret: true } } } } });
      expect(same.entries).toEqual([]);
      const rot = await plan({ variableGroups: { shared: { variables: { token: { secret: true, rotate: true } } } } });
      expect(lines(rot)).toEqual(["project:acme/Platform variable-groups: update variable shared/token rotate: false -> true"]);
      await cycle.apply({ client: rot.client, scope: rot.scope, budget: makeBudget() }, rot.entries[0]);
      expect(rot.client.writes()[0].body).toMatchObject({ variables: { token: { value: SECRET_VALUE, isSecret: true }, extra: { value: null, isSecret: true } } });
    });

    it("a variable that becomes secret reads its value from the environment; one that becomes plain sends the declared value", async () => {
      process.env.AZDO_SECRET_SHARED_PLAIN = SECRET_VALUE;
      const p = await plan({ variableGroups: { shared: { variables: { plain: { secret: true }, token: { value: "open" } } } } });
      for (const e of p.entries) await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, e);
      const [a, b] = p.client.writes().map((w) => (w.body as { variables: Record<string, Record<string, unknown>> }).variables);
      expect(a.plain).toMatchObject({ value: SECRET_VALUE, isSecret: true });
      expect(b.token).toEqual({ value: "open" });
    });

    it("redacts a secret echoed back in an error", async () => {
      process.env.AZDO_SECRET_NEWGRP_KEY = SECRET_VALUE;
      const p = await plan(
        { variableGroups: { newgrp: { variables: { key: { secret: true } } } } },
        routes({ [`POST ${WRITE}`]: new AzureDevOpsApiError(`bad value ${SECRET_VALUE}`, 400, "POST", WRITE) }),
      );
      const err = await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]).catch((e: Error) => e);
      expect(String(err)).toContain("[redacted]");
      expect(String(err)).not.toContain(SECRET_VALUE);
    });
  });

  describe("sharedWith", () => {
    it("reads a group by id for its references when the list returns them as null, and only when sharedWith is declared", async () => {
      const listed = routes({ [`GET ${LIST}`]: [{ ...GROUP, variableGroupProjectReferences: null }, { ...KV, variableGroupProjectReferences: null }], [`GET ${LIST}/7`]: { ...GROUP, variableGroupProjectReferences: [ref(PID, "Platform"), ref(OTHER, "Data")] } });
      const shared = await plan({ variableGroups: { shared: { sharedWith: ["Data"] } } }, listed);
      expect(shared.entries).toEqual([]);
      expect(shared.client.calls.filter((c) => c.path === `${LIST}/7`)).toHaveLength(1);
      const plain = await plan({ variableGroups: { shared: { description: "old" } } }, listed);
      expect(plain.entries).toEqual([]);
      expect(plain.client.calls.filter((c) => c.path === `${LIST}/7`)).toHaveLength(0);
    });

    it("diffs the other projects by name and ignores the group's own project", async () => {
      expect((await plan({ variableGroups: { shared: { sharedWith: ["Platform"] } } })).entries).toEqual([]);
      const p = await plan({ variableGroups: { shared: { sharedWith: ["Data"] } } });
      expect(lines(p)).toEqual(['project:acme/Platform variable-groups: update variable-group shared sharedWith: [] -> ["Data"]']);
    });

    it("an update sends variableGroupProjectReferences with the added project", async () => {
      const p = await plan({ variableGroups: { shared: { sharedWith: ["Data"] } } });
      await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
      expect(p.client.writes()[0].body).toMatchObject({ variableGroupProjectReferences: [{ projectReference: { id: PID } }, { projectReference: { id: OTHER, name: "Data" } }] });
    });
  });

  it("plans previously as a rename of the group", async () => {
    const p = await plan({ variableGroups: { renamed: { previously: "shared" } } });
    expect(p.entries[0]).toMatchObject({ kind: "update", key: "renamed", fields: [{ field: "name", before: "shared", after: "renamed" }] });
    await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]);
    expect(p.client.writes()[0].body).toMatchObject({ name: "renamed", variableGroupProjectReferences: [{ name: "renamed" }] });
  });

  it("fieldPath gives the policy path", () => {
    const g = { kind: "update", resourceType: "variable-group", key: "shared" } as never;
    const v = { kind: "update", resourceType: "variable", key: "shared/token" } as never;
    expect(cycle.fieldPath(scopeOf({}), g, "description")).toBe("orgs.acme.projects.Platform.variableGroups.shared.description");
    expect(cycle.fieldPath(scopeOf({}), g, "name")).toBe("orgs.acme.projects.Platform.variableGroups.shared.previously");
    expect(cycle.fieldPath(scopeOf({}), v, "isReadOnly")).toBe("orgs.acme.projects.Platform.variableGroups.shared.variables.token.isReadOnly");
  });

  it("an absent project is an error unless it will be created", async () => {
    const nf = new AzureDevOpsApiError("404", 404, "GET", LIST);
    await expect(plan({ variableGroups: { a: {} } }, { [`GET ${LIST}`]: nf })).rejects.toThrow(/project 'Platform' was not found/);
    expect((await plan({ create: true, variableGroups: { a: { variables: { x: { value: "1" } } } } }, { [`GET ${LIST}`]: nf })).entries.map((e) => e.kind)).toEqual(["create"]);
  });
});

describe("variableGroupId", () => {
  it("finds a group id by name without regard to case, and errors for a missing one", async () => {
    const client = fakeClient(routes());
    expect(await variableGroupId(client, "Platform", "SHARED", makeBudget())).toBe(7);
    await expect(variableGroupId(client, "Platform", "nope", makeBudget())).rejects.toThrow(/variable group 'nope' was not found in project 'Platform'/);
  });
});
