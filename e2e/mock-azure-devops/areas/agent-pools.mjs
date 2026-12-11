/**
 * Agent pools (organization) and agent queues (project), shaped as
 * `TaskAgentPool` and `TaskAgentQueue` in the 7.1 reference:
 *
 *   GET    _apis/distributedtask/pools                          list (poolType filter; no paging documented)
 *   GET    _apis/distributedtask/pools/{poolId}
 *   POST   _apis/distributedtask/pools                          create, body { name, poolType, autoProvision, autoUpdate }
 *   PATCH  _apis/distributedtask/pools/{poolId}                 update; a hosted pool cannot be changed
 *   GET    {project}/_apis/distributedtask/queues               list (no paging documented)
 *   POST   {project}/_apis/distributedtask/queues               add, body { name, pool: { id } }, ?authorizePipelines
 *   DELETE {project}/_apis/distributedtask/queues/{queueId}     delete; there is no update
 *
 * Every organization starts with a hosted pool, `Azure Pipelines`, and a
 * self-hosted `Default` pool, both with autoProvision, so a project gets a
 * queue on each the first time it is touched. A pool created with
 * autoProvision gets a queue in every existing project.
 */

import { badRequest, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

function poolView(org, p) {
  return {
    id: p.id,
    name: p.name,
    scope: org.id,
    isHosted: p.isHosted,
    isLegacy: false,
    poolType: p.poolType,
    size: 0,
    autoProvision: p.autoProvision,
    autoUpdate: p.autoUpdate,
    autoSize: false,
    options: "none",
  };
}

function poolRef(org, p) {
  const { id, name, scope, isHosted, isLegacy, poolType, size, options } = poolView(org, p);
  return { id, name, scope, isHosted, isLegacy, poolType, size, options };
}

function queueView(org, q) {
  return { id: q.id, name: q.name, projectId: q.projectId, pool: poolRef(org, org.pools.get(q.poolId)) };
}

const findPool = (org, idOrName) => {
  for (const p of org.pools.values()) if (String(p.id) === String(idOrName) || p.name.toLowerCase() === String(idOrName).toLowerCase()) return p;
  return undefined;
};

function addPool(org, spec) {
  const id = ++org.nextPoolId;
  const p = {
    id,
    name: spec.name,
    isHosted: spec.isHosted === true,
    poolType: spec.poolType ?? "automation",
    autoProvision: spec.autoProvision ?? false,
    autoUpdate: spec.autoUpdate ?? true,
  };
  org.pools.set(id, p);
  return p;
}

function addQueue(org, project, pool) {
  const id = ++org.nextQueueId;
  const q = { id, name: pool.name, projectId: project.id, poolId: pool.id };
  org.queues.set(id, q);
  return q;
}

const hasQueue = (org, project, pool) => [...org.queues.values()].some((q) => q.projectId === project.id && q.poolId === pool.id);

/** A project gets a queue on each autoProvision pool the first time it is touched. */
function provision(org, project) {
  if (org.provisioned.has(project.id)) return;
  org.provisioned.add(project.id);
  for (const pool of org.pools.values()) if (pool.autoProvision && !hasQueue(org, project, pool)) addQueue(org, project, pool);
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  if (!p) return { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
  provision(ctx.org, p);
  return { p };
}

export default {
  name: "agentPools",

  init(org) {
    org.pools = new Map();
    org.queues = new Map();
    org.nextPoolId = 0;
    org.nextQueueId = 0;
    org.provisioned = new Set();
    addPool(org, { name: "Azure Pipelines", isHosted: true, autoProvision: true, autoUpdate: true });
    addPool(org, { name: "Default", autoProvision: true, autoUpdate: true });
  },

  /** Seed shape: `agentPools: { Name: { isHosted?, autoProvision?, autoUpdate? } }` and `projects: { Name: { queues: ["PoolName"] } }`. */
  seed(org, orgSeed) {
    for (const [name, spec] of Object.entries(orgSeed.agentPools ?? {})) {
      const existing = findPool(org, name);
      if (existing) Object.assign(existing, spec);
      else addPool(org, { ...spec, name });
    }
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      if (!project) continue;
      provision(org, project);
      for (const poolName of p.queues ?? []) {
        const pool = findPool(org, poolName);
        if (pool && !hasQueue(org, project, pool)) addQueue(org, project, pool);
      }
    }
  },

  /**
   * Out-of-band change:
   *   `{ area: "agentPools", org, pool, set: { autoProvision?, autoUpdate? } }`
   *   `{ area: "agentPools", org, project, queue: "PoolName", delete: true }`
   *   `{ area: "agentPools", org, project, addQueue: "PoolName" }`
   */
  change(org, body) {
    if (body.pool !== undefined) {
      const p = findPool(org, body.pool);
      if (!p) return { status: 404, body: { message: `no pool ${body.pool}` } };
      for (const k of ["autoProvision", "autoUpdate"]) if (k in (body.set ?? {})) p[k] = body.set[k];
      return { status: 200, body: poolView(org, p) };
    }
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    provision(org, project);
    if (body.addQueue !== undefined) {
      const pool = findPool(org, body.addQueue);
      if (!pool) return { status: 404, body: { message: `no pool ${body.addQueue}` } };
      return { status: 201, body: queueView(org, addQueue(org, project, pool)) };
    }
    const pool = findPool(org, body.queue ?? "");
    const q = pool && [...org.queues.values()].find((x) => x.projectId === project.id && x.poolId === pool.id);
    if (!q) return { status: 404, body: { message: `no queue ${body.queue}` } };
    org.queues.delete(q.id);
    return { status: 204 };
  },

  routes: [
    {
      method: "GET",
      path: "_apis/distributedtask/pools",
      area: "agentPools",
      handle(ctx) {
        const type = ctx.query.get("poolType");
        return list(ctx, [...ctx.org.pools.values()].filter((p) => type === null || p.poolType === type).map((p) => poolView(ctx.org, p)));
      },
    },
    {
      method: "GET",
      path: "_apis/distributedtask/pools/{poolId}",
      area: "agentPools",
      handle(ctx) {
        const p = findPool(ctx.org, ctx.params.poolId);
        return p ? ok(poolView(ctx.org, p)) : notFound(`TF400813: The pool ${ctx.params.poolId} does not exist.`);
      },
    },
    {
      method: "POST",
      path: "_apis/distributedtask/pools",
      area: "agentPools",
      handle(ctx) {
        const b = ctx.body ?? {};
        if (typeof b.name !== "string" || b.name === "") return badRequest("An agent pool name is required.");
        if (findPool(ctx.org, b.name)) return { status: 409, body: { message: `TF400813: An agent pool named ${b.name} already exists.` } };
        const p = addPool(ctx.org, { name: b.name, poolType: b.poolType, autoProvision: b.autoProvision, autoUpdate: b.autoUpdate });
        if (p.autoProvision) {
          for (const project of ctx.org.projects.values()) {
            provision(ctx.org, project);
            if (!hasQueue(ctx.org, project, p)) addQueue(ctx.org, project, p);
          }
        }
        return ok(poolView(ctx.org, p));
      },
    },
    {
      method: "PATCH",
      path: "_apis/distributedtask/pools/{poolId}",
      area: "agentPools",
      handle(ctx) {
        const p = findPool(ctx.org, ctx.params.poolId);
        if (!p || !/^\d+$/.test(ctx.params.poolId)) return notFound(`TF400813: The pool ${ctx.params.poolId} does not exist.`);
        if (p.isHosted) return badRequest("A pool that is hosted by the service cannot be changed.");
        const b = ctx.body ?? {};
        if (typeof b.autoProvision === "boolean") p.autoProvision = b.autoProvision;
        if (typeof b.autoUpdate === "boolean") p.autoUpdate = b.autoUpdate;
        if (typeof b.name === "string" && b.name !== "") p.name = b.name;
        return ok(poolView(ctx.org, p));
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/distributedtask/queues",
      area: "agentQueues",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        return list(ctx, [...ctx.org.queues.values()].filter((q) => q.projectId === p.id).map((q) => queueView(ctx.org, q)));
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/distributedtask/queues",
      area: "agentQueues",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const poolId = ctx.body?.pool?.id;
        const pool = poolId === undefined ? undefined : ctx.org.pools.get(poolId);
        if (!pool) return badRequest(`TF400813: The agent pool ${poolId} does not exist.`);
        if (hasQueue(ctx.org, p, pool)) return { status: 409, body: { message: `TF400813: The project already has a queue on agent pool ${pool.name}.` } };
        return ok(queueView(ctx.org, addQueue(ctx.org, p, pool)));
      },
    },
    {
      method: "DELETE",
      path: "{project}/_apis/distributedtask/queues/{queueId}",
      area: "agentQueues",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const q = ctx.org.queues.get(Number(ctx.params.queueId));
        if (!q || q.projectId !== p.id) return notFound(`TF400813: The agent queue ${ctx.params.queueId} does not exist.`);
        ctx.org.queues.delete(q.id);
        return noContent();
      },
    },
  ],
};
