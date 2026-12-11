import { describe, expect, it } from "vitest";
import { GovernanceConfigError } from "../config/errors.js";
import type { OrgConfig } from "../config/types.js";
import { agentPoolId, agentPoolsCycle as cycle } from "./agent-pools.js";
import { diffContext, fakeClient, makeBudget, orgScope, type FakeAnswer } from "./_testutil.js";

const LIST = "_apis/distributedtask/pools";
const LIVE = [
  { id: 7, name: "Azure Pipelines", isHosted: true, autoProvision: true, autoUpdate: true },
  { id: 12, name: "build", isHosted: false, autoProvision: false, autoUpdate: true },
  { id: 13, name: "other", isHosted: false, autoProvision: false, autoUpdate: false },
];

async function plan(config: OrgConfig, routes: Record<string, FakeAnswer> = { [`GET ${LIST}`]: LIVE }) {
  const scope = orgScope("acme", config);
  const client = fakeClient(routes);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, ...cycle.diff(desired, live, diffContext(scope, ["agent-pool"])) };
}

describe("agent-pools cycle", () => {
  it("is declared by agentPools and reads only automation pools", async () => {
    expect(cycle.scopeKind).toBe("org");
    expect(cycle.verb).toBe("org-unit");
    expect(cycle.buildDesired(orgScope("acme", {}))).toBeUndefined();
    const { client } = await plan({ agentPools: { build: {} } });
    expect(client.calls[0].query).toEqual({ poolType: "automation" });
  });

  it("plans a changed field, without ids", async () => {
    const { entries } = await plan({ agentPools: { build: { autoProvision: true, autoUpdate: true } } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "update", resourceType: "agent-pool", key: "build", fields: [{ field: "autoProvision", before: false, after: true }] });
  });

  it("does not compare fields the policy leaves out", async () => {
    expect((await plan({ agentPools: { build: {} } })).entries).toEqual([]);
    expect((await plan({ agentPools: { build: { autoUpdate: true } } })).entries).toEqual([]);
  });

  it("never deletes: an undeclared pool is in no change, even when the policy owns agent-pool", async () => {
    const r = await plan({ agentPools: { build: {} } });
    expect(r.entries).toEqual([]);
    expect(r.managedCounts).toEqual({});
  });

  it("a declared pool that is missing is an error naming it, unless create is true", async () => {
    await expect(plan({ agentPools: { ghost: { autoUpdate: true } } })).rejects.toThrow(/not found in organization 'acme': ghost/);
    const r = await plan({ agentPools: { ghost: { create: true, autoUpdate: true } } });
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create ghost"]);
  });

  it("a field declared on a hosted pool is a policy error (exit 2); an empty declaration is fine", async () => {
    const err = await plan({ agentPools: { "Azure Pipelines": { autoUpdate: false } } }).catch((e) => e);
    expect(err).toBeInstanceOf(GovernanceConfigError);
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain("'Azure Pipelines'");
    expect((await plan({ agentPools: { "azure pipelines": {} } })).entries).toEqual([]);
  });

  it("fieldPath gives the policy path", () => {
    const e = { kind: "update", resourceType: "agent-pool", key: "build" } as never;
    expect(cycle.fieldPath(orgScope("acme", {}), e, "autoUpdate")).toBe("orgs.acme.agentPools.build.autoUpdate");
  });

  describe("apply", () => {
    it("PATCHes an update by id with the changed fields", async () => {
      const { client, scope, entries } = await plan({ agentPools: { build: { autoProvision: true, autoUpdate: false } } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toEqual([expect.objectContaining({ method: "PATCH", path: `${LIST}/12`, body: { autoProvision: true, autoUpdate: false } })]);
    });

    it("POSTs a create with the declared fields only", async () => {
      const { client, scope, entries } = await plan({ agentPools: { ghost: { create: true, autoProvision: false } } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toEqual([expect.objectContaining({ method: "POST", path: LIST, body: { name: "ghost", poolType: "automation", autoProvision: false } })]);
    });
  });

  it("agentPoolId matches without regard to case, reads once, and again on a miss", async () => {
    const client = fakeClient({ [`GET ${LIST}`]: LIVE });
    const budget = makeBudget();
    expect(await agentPoolId(client, "BUILD", budget)).toBe(12);
    expect(await agentPoolId(client, "other", budget)).toBe(13);
    expect(client.calls).toHaveLength(1);
    await expect(agentPoolId(client, "ghost", budget)).rejects.toThrow(/agent pool 'ghost' was not found/);
    expect(client.calls).toHaveLength(2);
  });
});
