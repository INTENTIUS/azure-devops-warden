/**
 * The `agent-pools` cycle: the agent pools the policy declares, in the organization.
 *
 *   GET   _apis/distributedtask/pools?poolType=automation    read (the reference documents no paging)
 *   POST  _apis/distributedtask/pools                        create, body { name, poolType, autoProvision?, autoUpdate? }
 *   PATCH _apis/distributedtask/pools/{poolId}               autoProvision, autoUpdate
 *
 * Only declared pools are read into the diff and a pool is never deleted, so
 * `owned` has no effect here. A declared pool that does not exist is an error
 * naming it, unless it sets `create: true`. A hosted pool (`isHosted`) is
 * never written: declaring `autoProvision` or `autoUpdate` on one is a policy
 * error, exit 2.
 *
 * The queues a project has on a pool belong to the `agent-queues` cycle, which
 * also uses `agentPoolId` below to turn a pool name into the id a queue needs.
 */

import type { ChangeSetEntry, RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { GovernanceConfigError } from "../config/errors.js";
import type { AgentPoolConfig } from "../config/types.js";
import { declaredFieldChanges, defineCycle, diffNamed, policyFieldPath } from "./_shared.js";

const POOLS = "_apis/distributedtask/pools";

/** A pool as the cycle compares it. `id` rides along for the write and is never compared. */
export interface LivePool {
  id: number;
  name: string;
  isHosted: boolean;
  autoProvision?: boolean;
  autoUpdate?: boolean;
}

interface ApiPool {
  id: number;
  name: string;
  isHosted?: boolean;
  autoProvision?: boolean;
  autoUpdate?: boolean;
}

type Desired = Pick<AgentPoolConfig, "create" | "autoProvision" | "autoUpdate">;

/** Every automation pool of the organization (deployment pools are a different object and are left out). */
export async function listAgentPools(client: AzureDevOpsClient, budget: RateBudget): Promise<LivePool[]> {
  const pools = await client.list<ApiPool>("agentPools", POOLS, budget, { query: { poolType: "automation" } });
  return pools.map((p) => ({ id: p.id, name: p.name, isHosted: p.isHosted === true, autoProvision: p.autoProvision, autoUpdate: p.autoUpdate }));
}

const poolIds = new WeakMap<AzureDevOpsClient, Map<string, number>>();

/**
 * A pool's id from its name, matched without regard to case. The list is read
 * once per client and again on a miss, so a pool created earlier in the run is found.
 */
export async function agentPoolId(client: AzureDevOpsClient, name: string, budget: RateBudget): Promise<number> {
  const key = name.toLowerCase();
  let ids = poolIds.get(client);
  let id = ids?.get(key);
  if (id === undefined) {
    ids = new Map((await listAgentPools(client, budget)).map((p) => [p.name.toLowerCase(), p.id]));
    poolIds.set(client, ids);
    id = ids.get(key);
  }
  if (id === undefined) throw new AzureDevOpsApiError(`agent pool '${name}' was not found in organization '${client.organization}'`, 404, "GET", POOLS);
  return id;
}

export const agentPoolsCycle = defineCycle({
  name: "agent-pools",
  verb: "org-unit",
  scopeKind: "org",
  ownedTypes: [],
  buildDesired(scope) {
    const pools = scope.config.agentPools;
    if (pools === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(pools).map(([name, p]) => [name, { create: p.create, autoProvision: p.autoProvision, autoUpdate: p.autoUpdate } as Desired]),
    );
  },

  async fetchLive({ client, budget }, desired): Promise<Map<string, LivePool>> {
    const live = new Map((await listAgentPools(client, budget)).map((p) => [p.name, p]));
    const lower = new Map([...live].map(([n, p]) => [n.toLowerCase(), p]));
    const missing: string[] = [];
    const hosted: string[] = [];
    for (const [name, d] of Object.entries(desired)) {
      const pool = lower.get(name.toLowerCase());
      if (pool === undefined) {
        if (d.create !== true) missing.push(name);
      } else if (pool.isHosted && (d.autoProvision !== undefined || d.autoUpdate !== undefined)) {
        hosted.push(name);
      }
    }
    if (hosted.length > 0) {
      throw new GovernanceConfigError(
        `agent pool${hosted.length > 1 ? "s" : ""} ${hosted.map((n) => `'${n}'`).join(", ")} in organization '${client.organization}' ${hosted.length > 1 ? "are" : "is"} hosted by Azure DevOps and cannot be changed; remove autoProvision and autoUpdate from ${hosted.length > 1 ? "them" : "it"}`,
      );
    }
    if (missing.length > 0) {
      throw new Error(
        `declared agent pool${missing.length > 1 ? "s" : ""} not found in organization '${client.organization}': ${missing.join(", ")}. Set create: true on a pool to have it created.`,
      );
    }
    return live;
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const declared = new Set(Object.keys(desired).map((n) => n.toLowerCase()));
    // Only declared pools are read into the diff, so none can be planned as a delete.
    const liveDeclared = new Map([...live].filter(([n]) => declared.has(n.toLowerCase())));
    const wanted = Object.fromEntries(Object.entries(desired).map(([n, d]) => [n, { autoProvision: d.autoProvision, autoUpdate: d.autoUpdate }]));
    diffNamed({
      resourceType: "agent-pool",
      desired: wanted,
      live: liveDeclared,
      // A hosted pool is never written; fetchLive has already refused a declared field on one.
      compareFields: (d, l) => (l.isHosted ? [] : declaredFieldChanges(d, l, ["autoProvision", "autoUpdate"])),
      ctx,
      out: entries,
    });
    return { entries, managedCounts: {} };
  },

  async apply({ client, budget }, entry) {
    if (entry.kind === "create") {
      const after = entry.after as Desired;
      const body: Record<string, unknown> = { name: entry.key, poolType: "automation" };
      if (after.autoProvision !== undefined) body.autoProvision = after.autoProvision;
      if (after.autoUpdate !== undefined) body.autoUpdate = after.autoUpdate;
      await client.send("POST", "agentPools", POOLS, body, budget);
      return;
    }
    if (entry.kind === "update") {
      const id = (entry.before as LivePool).id;
      const body = Object.fromEntries((entry.fields ?? []).map((f) => [f.field, f.after]));
      await client.send("PATCH", "agentPools", `${POOLS}/${id}`, body, budget);
    }
  },

  fieldPath: (scope, entry, field) => policyFieldPath(scope, "agentPools", entry.key, field),

  /**
   * Every self-hosted automation pool of the organization, with `autoProvision`
   * and `autoUpdate`. A hosted pool has nothing the warden writes, so it is
   * named in a note and left out.
   */
  async dump({ client, budget }) {
    const pools: Record<string, AgentPoolConfig> = {};
    const hosted: string[] = [];
    for (const p of await listAgentPools(client, budget)) {
      if (p.isHosted) {
        hosted.push(p.name);
        continue;
      }
      const pool: AgentPoolConfig = {};
      if (typeof p.autoProvision === "boolean") pool.autoProvision = p.autoProvision;
      if (typeof p.autoUpdate === "boolean") pool.autoUpdate = p.autoUpdate;
      pools[p.name] = pool;
    }
    const notes = hosted.length === 0 ? [] : [`hosted agent pool${hosted.length > 1 ? "s" : ""} ${hosted.sort().join(", ")}: hosted by Azure DevOps, nothing to manage`];
    return { config: Object.keys(pools).length === 0 ? {} : { agentPools: pools }, notes };
  },
});
