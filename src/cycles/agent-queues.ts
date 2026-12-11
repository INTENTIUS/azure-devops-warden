/**
 * The `agent-queues` cycle: the pools a declared project has a queue on.
 *
 *   GET    {project}/_apis/distributedtask/queues                   read (the reference documents no paging)
 *   POST   {project}/_apis/distributedtask/queues?authorizePipelines=false   add, body { name, pool: { id } }
 *   DELETE {project}/_apis/distributedtask/queues/{queueId}         delete (a queue has no update)
 *
 * The policy keys `agentQueues` by pool name and a queue is named after its
 * pool. A missing queue is added with `authorizePipelines=false`, so adding
 * it never opens it to every pipeline.
 *
 * A live queue the policy does not declare is deleted only when `owned`
 * lists `agent-queue`. The queue of a hosted pool is never deleted, and
 * neither is the queue of a pool with `autoProvision`, because the service
 * puts that one in every project; the run names it in a warning instead.
 *
 * A queue on a pool that does not exist yet is planned with a warning. In an
 * apply the `agent-pools` cycle runs first, and the add fails naming the pool
 * when it is still missing.
 *
 * `agentQueueId` turns a queue name into its id for other cycles.
 */

import type { ChangeSetEntry, RateBudget } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import type { AgentQueueConfig } from "../config/types.js";
import { agentPoolId, listAgentPools } from "./agent-pools.js";
import { defineCycle, diffNamed, isNotFound, policyFieldPath } from "./_shared.js";

const QUEUES = "_apis/distributedtask/queues";

/** A queue as the cycle compares it. `id` rides along for the write and is never compared. */
export interface LiveQueue {
  id: number;
  name: string;
  poolName: string;
  isHosted: boolean;
}

export interface ApiQueue {
  id: number;
  name: string;
  pool?: { id: number; name: string; isHosted?: boolean };
}

/** What `fetchLive` reads: the project's queues by pool name, and what the organization's pools say about provisioning. */
export interface LiveQueues {
  queues: Map<string, LiveQueue>;
  /** Lower-cased names of the pools that exist. */
  pools: Set<string>;
  /** Lower-cased names of the pools with `autoProvision`. */
  autoProvisioned: Set<string>;
}

export async function readQueues(client: AzureDevOpsClient, project: string, budget: RateBudget): Promise<ApiQueue[]> {
  return client.list<ApiQueue>("agentQueues", projectPath(project, QUEUES), budget);
}

const queueIds = new WeakMap<AzureDevOpsClient, Map<string, Map<string, number>>>();

/**
 * A queue's id from its project and queue name, matched without regard to
 * case. The list is read once per project and again on a miss, so a queue
 * added earlier in the run is found. Other cycles that address a queue
 * (pipeline permissions) call this.
 */
export async function agentQueueId(client: AzureDevOpsClient, project: string, name: string, budget: RateBudget): Promise<number> {
  const pkey = project.toLowerCase();
  let byProject = queueIds.get(client);
  if (byProject === undefined) queueIds.set(client, (byProject = new Map()));
  let id = byProject.get(pkey)?.get(name.toLowerCase());
  if (id === undefined) {
    const ids = new Map((await readQueues(client, project, budget)).map((q) => [q.name.toLowerCase(), q.id]));
    byProject.set(pkey, ids);
    id = ids.get(name.toLowerCase());
  }
  if (id === undefined) {
    throw new AzureDevOpsApiError(`agent queue '${name}' was not found in project '${project}' of organization '${client.organization}'`, 404, "GET", QUEUES);
  }
  return id;
}

export const agentQueuesCycle = defineCycle({
  name: "agent-queues",
  verb: "org-unit",
  scopeKind: "project",
  ownedTypes: ["agent-queue"],
  buildDesired(scope) {
    const queues = scope.config.agentQueues;
    if (queues === undefined) return undefined;
    return Object.fromEntries(Object.keys(queues).map((pool) => [pool, {}]));
  },

  async fetchLive({ client, scope, budget }): Promise<LiveQueues> {
    let apiQueues: ApiQueue[];
    try {
      apiQueues = await readQueues(client, scope.project, budget);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // As in the repos cycle: before a rename the project is under its former name, before a create it is not there yet.
      if (scope.previously !== undefined) {
        try {
          apiQueues = await readQueues(client, scope.previously, budget);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          apiQueues = [];
        }
      } else if (scope.config.create === true) {
        apiQueues = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", QUEUES);
      }
    }
    const queues = new Map<string, LiveQueue>();
    for (const q of apiQueues) {
      const poolName = q.pool?.name ?? q.name;
      queues.set(poolName, { id: q.id, name: q.name, poolName, isHosted: q.pool?.isHosted === true });
    }
    const pools = await listAgentPools(client, budget);
    return {
      queues,
      pools: new Set(pools.map((p) => p.name.toLowerCase())),
      autoProvisioned: new Set(pools.filter((p) => p.autoProvision === true).map((p) => p.name.toLowerCase())),
    };
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const warnings: string[] = [];
    const declared = new Set(Object.keys(desired).map((n) => n.toLowerCase()));
    // The queue of a hosted pool, and the queue an autoProvision pool puts in every project, are not the policy's to delete.
    const candidates = new Map<string, LiveQueue>();
    for (const [pool, q] of live.queues) {
      const lower = pool.toLowerCase();
      if (!declared.has(lower)) {
        if (q.isHosted) continue;
        if (live.autoProvisioned.has(lower)) {
          warnings.push(`queue ${pool} is provisioned by pool ${pool} (autoProvision) and is not removed`);
          continue;
        }
      }
      candidates.set(pool, q);
    }
    const count = diffNamed({
      resourceType: "agent-queue",
      desired,
      live: candidates,
      // A queue has no field to update: it exists or it does not.
      compareFields: () => [],
      ctx,
      out: entries,
    });
    for (const e of entries) {
      if (e.kind === "create" && !live.pools.has(e.key.toLowerCase())) {
        warnings.push(`agent pool ${e.key} does not exist yet; adding its queue fails unless the agent-pools cycle creates the pool first`);
      }
    }
    return { entries, managedCounts: { "agent-queue": count }, warnings };
  },

  async apply({ client, scope, budget }, entry) {
    const base = projectPath(scope.project, QUEUES);
    if (entry.kind === "create") {
      const poolId = await agentPoolId(client, entry.key, budget);
      await client.send("POST", "agentQueues", base, { name: entry.key, pool: { id: poolId } }, budget, { authorizePipelines: false });
      return;
    }
    if (entry.kind === "delete") {
      const id = (entry.before as LiveQueue).id;
      await client.send("DELETE", "agentQueues", `${base}/${id}`, undefined, budget);
    }
  },

  fieldPath: (scope, entry) => policyFieldPath(scope, "agentQueues", entry.key),

  /**
   * The queues the cycle manages, keyed by pool. The queue of a hosted pool
   * and the queue an autoProvision pool puts in every project are not the
   * policy's to add or remove, so they are named in a note and left out.
   */
  async dump({ client, scope, budget }) {
    const pools = await listAgentPools(client, budget);
    const autoProvisioned = new Set(pools.filter((p) => p.autoProvision === true).map((p) => p.name.toLowerCase()));
    const queues: Record<string, AgentQueueConfig> = {};
    const skipped: string[] = [];
    for (const q of await readQueues(client, scope.project, budget)) {
      const pool = q.pool?.name ?? q.name;
      if (q.pool?.isHosted === true || autoProvisioned.has(pool.toLowerCase())) skipped.push(pool);
      else queues[pool] = {};
    }
    const notes = skipped.length === 0 ? [] : [`queue${skipped.length > 1 ? "s" : ""} on ${skipped.sort().join(", ")}: on a hosted pool or provisioned by its pool (autoProvision), not the policy's to add or remove`];
    return { config: Object.keys(queues).length === 0 ? {} : { agentQueues: queues }, notes };
  },
});
