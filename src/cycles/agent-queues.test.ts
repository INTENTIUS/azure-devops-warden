import { describe, expect, it } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { ProjectConfig } from "../config/types.js";
import { agentQueueId, agentQueuesCycle as cycle } from "./agent-queues.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer } from "./_testutil.js";

const QUEUES = "Platform/_apis/distributedtask/queues";
const POOLS = "_apis/distributedtask/pools";

const pool = (id: number, name: string, isHosted = false) => ({ id, name, isHosted });
const queue = (id: number, name: string, isHosted = false) => ({ id, name, projectId: "p", pool: pool(id + 100, name, isHosted) });

const LIVE_QUEUES = [queue(1, "Azure Pipelines", true), queue(2, "build"), queue(3, "legacy"), queue(4, "shared")];
const LIVE_POOLS = [
  { id: 7, name: "Azure Pipelines", isHosted: true, autoProvision: true },
  { id: 102, name: "build", isHosted: false, autoProvision: false },
  { id: 103, name: "legacy", isHosted: false, autoProvision: false },
  { id: 104, name: "shared", isHosted: false, autoProvision: true },
  { id: 105, name: "gpu", isHosted: false, autoProvision: false },
];
const ROUTES = { [`GET ${QUEUES}`]: LIVE_QUEUES, [`GET ${POOLS}`]: LIVE_POOLS };

async function plan(config: ProjectConfig, routes: Record<string, FakeAnswer> = ROUTES, owned: string[] = []) {
  const scope = projectScope("Platform", config);
  const client = fakeClient(routes);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, ...cycle.diff(desired, live, diffContext(scope, owned)) };
}

describe("agent-queues cycle", () => {
  it("is declared by agentQueues, keyed by pool name", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.ownedTypes).toEqual(["agent-queue"]);
    expect(cycle.buildDesired(projectScope("Platform", {}))).toBeUndefined();
    expect(cycle.buildDesired(projectScope("Platform", { agentQueues: { build: {} } }))).toEqual({ build: {} });
  });

  it("plans nothing when every declared queue exists, and compares no field", async () => {
    expect((await plan({ agentQueues: { BUILD: {} } })).entries).toEqual([]);
    expect((await plan({ agentQueues: { build: {}, legacy: {} } })).entries).toEqual([]);
  });

  it("creates a missing queue and never deletes without owned", async () => {
    const r = await plan({ agentQueues: { build: {}, gpu: {} } });
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create gpu"]);
  });

  it("deletes an undeclared queue only when owned lists agent-queue", async () => {
    const r = await plan({ agentQueues: { build: {} } }, ROUTES, ["agent-queue"]);
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["delete legacy"]);
    expect(r.managedCounts).toEqual({ "agent-queue": 2 });
  });

  it("never deletes the queue of a hosted pool, owned or not", async () => {
    const r = await plan({ agentQueues: { build: {}, legacy: {} } }, ROUTES, ["agent-queue"]);
    expect(r.entries).toEqual([]);
  });

  it("an autoProvision pool's queue is not drift, and the plan notes it", async () => {
    const r = await plan({ agentQueues: { build: {}, legacy: {} } }, ROUTES, ["agent-queue"]);
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual(["queue shared is provisioned by pool shared (autoProvision) and is not removed"]);
  });

  it("warns when a queue is planned on a pool that does not exist yet", async () => {
    const r = await plan({ agentQueues: { ghost: {} } });
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create ghost"]);
    expect((r.warnings ?? []).join("\n")).toContain("agent pool ghost does not exist yet");
  });

  it("reads under the former project name, and errors for an absent project", async () => {
    const notFound = new AzureDevOpsApiError("404", 404, "GET", QUEUES);
    const renamed = projectScope("Platform", { previously: "Old", agentQueues: { build: {} } });
    const client = fakeClient({ [`GET ${QUEUES}`]: notFound, "GET Old/_apis/distributedtask/queues": LIVE_QUEUES, [`GET ${POOLS}`]: LIVE_POOLS });
    const live = await cycle.fetchLive({ client, scope: renamed, budget: makeBudget() }, cycle.buildDesired(renamed)!);
    expect(live.queues.get("build")?.id).toBe(2);
    await expect(plan({ agentQueues: { build: {} } }, { ...ROUTES, [`GET ${QUEUES}`]: notFound })).rejects.toThrow(/project 'Platform' was not found/);
    expect((await plan({ create: true, agentQueues: { build: {} } }, { ...ROUTES, [`GET ${QUEUES}`]: notFound })).entries.map((e) => e.kind)).toEqual(["create"]);
  });

  it("fieldPath gives the policy path of the queue", () => {
    const e = { kind: "create", resourceType: "agent-queue", key: "gpu" } as never;
    expect(cycle.fieldPath(projectScope("Platform", {}), e, "")).toBe("orgs.acme.projects.Platform.agentQueues.gpu");
  });

  describe("apply", () => {
    it("adds with authorizePipelines=false and the pool's id", async () => {
      const { client, scope, entries } = await plan({ agentQueues: { gpu: {} } });
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toEqual([expect.objectContaining({ method: "POST", path: QUEUES, query: { authorizePipelines: false }, body: { name: "gpu", pool: { id: 105 } } })]);
    });

    it("an add on a pool that is still missing fails naming it", async () => {
      const { client, scope, entries } = await plan({ agentQueues: { ghost: {} } });
      await expect(cycle.apply({ client, scope, budget: makeBudget() }, entries[0])).rejects.toThrow(/agent pool 'ghost' was not found/);
      expect(client.writes()).toEqual([]);
    });

    it("deletes by queue id", async () => {
      const { client, scope, entries } = await plan({ agentQueues: { build: {} } }, ROUTES, ["agent-queue"]);
      await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
      expect(client.writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `${QUEUES}/3` })]);
    });
  });

  it("agentQueueId resolves a queue name, reads once per project, and again on a miss", async () => {
    const client = fakeClient(ROUTES);
    const budget = makeBudget();
    expect(await agentQueueId(client, "Platform", "BUILD", budget)).toBe(2);
    expect(await agentQueueId(client, "platform", "legacy", budget)).toBe(3);
    expect(client.calls).toHaveLength(1);
    await expect(agentQueueId(client, "Platform", "ghost", budget)).rejects.toThrow(/agent queue 'ghost' was not found in project 'Platform'/);
    expect(client.calls).toHaveLength(2);
  });
});
