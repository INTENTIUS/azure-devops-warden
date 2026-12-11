/**
 * Pipeline environments and the checks on them, shaped as `EnvironmentInstance`
 * and `CheckConfiguration` in the 7.1 reference:
 *
 *   GET    {project}/_apis/distributedtask/environments                  list (name, $top, continuationToken)
 *   POST   {project}/_apis/distributedtask/environments                  create, body { name, description }
 *   PATCH  {project}/_apis/distributedtask/environments/{environmentId}  update, body { name, description }
 *   DELETE {project}/_apis/distributedtask/environments/{environmentId}
 *
 *   GET    {project}/_apis/pipelines/checks/configurations               resourceType, resourceId, $expand=settings
 *   POST   {project}/_apis/pipelines/checks/configurations
 *   PATCH  {project}/_apis/pipelines/checks/configurations/{id}          the body replaces the settings
 *   DELETE {project}/_apis/pipelines/checks/configurations/{id}
 *
 * The list leaves `settings` out unless `$expand=settings` is sent, as the
 * reference's list sample does. A check's timeout is a number of minutes.
 *
 * Seed shape: `projects: { Name: { environments: { prod: { description, checks: [{ type, settings, timeout }] } } } }`,
 * where `type` is `approval`, `task` or a raw `{ id, name }`.
 */

import { badRequest, error, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

export const TYPES = {
  approval: { id: "8c6f20a7-a545-4486-9777-f762fafe0d4d", name: "Approval" },
  task: { id: "fe1de3ee-a436-41b4-bb20-f6eb4cb879a7", name: "Task Check" },
};
const KNOWN_TYPE_IDS = new Set(Object.values(TYPES).map((t) => t.id));

function envView(org, e) {
  const p = org.projects.get(e.projectId);
  return { id: e.id, name: e.name, description: e.description, project: { id: p.id, name: p.name }, createdOn: "2026-01-01T00:00:00Z", resources: [] };
}

function findEnv(org, project, idOrName) {
  const key = String(decodeURIComponent(idOrName)).toLowerCase();
  for (const e of org.environments.values()) {
    if (project && e.projectId !== project.id) continue;
    if (String(e.id) === key || e.name.toLowerCase() === key) return e;
  }
  return undefined;
}

function checkView(org, c, expand) {
  const p = org.projects.get(c.projectId);
  const e = org.environments.get(c.envId);
  const url = `https://dev.azure.com/${org.name}/${p.id}/_apis/pipelines/checks/configurations/${c.id}`;
  const out = {
    id: c.id,
    type: c.type,
    timeout: c.timeout,
    createdOn: "2026-01-01T00:00:00Z",
    modifiedOn: "2026-01-01T00:00:00Z",
    _links: { self: { href: url } },
    url,
    resource: { type: "environment", id: String(e.id), name: e.name },
  };
  if (expand) out.settings = c.settings;
  return out;
}

function typeOf(t) {
  if (typeof t === "string") return TYPES[t];
  return t;
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function addCheck(org, project, env, spec) {
  const type = typeOf(spec.type);
  const id = ++org.checkCounter;
  const c = { id, projectId: project.id, envId: env.id, type, timeout: spec.timeout, settings: structuredClone(spec.settings ?? {}) };
  org.checks.set(id, c);
  return c;
}

function addEnv(org, project, name, description) {
  const id = ++org.envCounter;
  const e = { id, projectId: project.id, name, description };
  org.environments.set(id, e);
  return e;
}

function checkOr404(ctx, p) {
  const found = ctx.org.checks.get(Number(ctx.params.id));
  return found && found.projectId === p.id ? found : undefined;
}

export default {
  name: "environments",

  init(org) {
    org.environments = new Map();
    org.checks = new Map();
    org.envCounter = 0;
    org.checkCounter = 0;
  },

  seed(org, orgSeed) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const [name, e] of Object.entries(p.environments ?? {})) {
        if (findEnv(org, project, name)) continue;
        const env = addEnv(org, project, name, e.description);
        for (const spec of e.checks ?? []) addCheck(org, project, env, spec);
      }
    }
  },

  /**
   * Out-of-band change, all with `{ area: "environments", org, project, environment }`:
   *   `set: { description }`                                  change the environment
   *   `delete: true`                                          delete it
   *   `check: "approval" | "business-hours" | "<displayName>", set: { timeout?, settings? }`   merge into that check's fields
   *   `check: ..., delete: true`                              delete that check
   *   `addCheck: { type, settings, timeout }`                 add a check
   *   `create: { description }`                               add the environment
   */
  change(org, body) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    if (body.create) {
      const e = addEnv(org, project, body.environment, body.create.description);
      return { status: 201, body: envView(org, e) };
    }
    const env = findEnv(org, project, body.environment ?? "");
    if (!env) return { status: 404, body: { message: `no environment ${body.environment}` } };
    if (body.addCheck) return { status: 201, body: checkView(org, addCheck(org, project, env, body.addCheck), true) };
    if (body.check !== undefined) {
      const c = [...org.checks.values()].find((x) => {
        if (x.envId !== env.id) return false;
        if (body.check === "approval") return x.type.id === TYPES.approval.id;
        if (body.check === "business-hours") return x.settings?.definitionRef?.name === "evaluateBusinessHours";
        return x.settings?.displayName === body.check;
      });
      if (!c) return { status: 404, body: { message: `no check ${body.check}` } };
      if (body.delete) {
        org.checks.delete(c.id);
        return { status: 204 };
      }
      const set = body.set ?? {};
      if ("timeout" in set) c.timeout = set.timeout;
      if (set.settings) c.settings = { ...c.settings, ...structuredClone(set.settings) };
      return { status: 200, body: checkView(org, c, true) };
    }
    if (body.delete) {
      for (const c of [...org.checks.values()]) if (c.envId === env.id) org.checks.delete(c.id);
      org.environments.delete(env.id);
      return { status: 204 };
    }
    if (body.set && "description" in body.set) env.description = body.set.description;
    return { status: 200, body: envView(org, env) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/distributedtask/environments",
      area: "environments",
      paging: { continuation: true },
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const name = ctx.query.get("name");
        const all = [...ctx.org.environments.values()].filter((e) => e.projectId === p.id && (name === null || e.name.toLowerCase() === name.toLowerCase()));
        return list(ctx, all.map((e) => envView(ctx.org, e)));
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/distributedtask/environments",
      area: "environments",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const name = ctx.body?.name;
        if (typeof name !== "string" || name === "") return badRequest("An environment name is required.");
        if (findEnv(ctx.org, p, name)) return error(409, `Environment ${name} already exists.`, "EnvironmentExistsException");
        return ok(envView(ctx.org, addEnv(ctx.org, p, name, ctx.body.description)));
      },
    },
    {
      method: "PATCH",
      path: "{project}/_apis/distributedtask/environments/{environmentId}",
      area: "environments",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const e = findEnv(ctx.org, p, ctx.params.environmentId);
        if (!e) return notFound(`Environment ${ctx.params.environmentId} does not exist.`);
        const b = ctx.body ?? {};
        if (typeof b.name === "string") e.name = b.name;
        if ("description" in b) e.description = b.description;
        return ok(envView(ctx.org, e));
      },
    },
    {
      method: "DELETE",
      path: "{project}/_apis/distributedtask/environments/{environmentId}",
      area: "environments",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const e = findEnv(ctx.org, p, ctx.params.environmentId);
        if (!e) return notFound(`Environment ${ctx.params.environmentId} does not exist.`);
        for (const c of [...ctx.org.checks.values()]) if (c.envId === e.id) ctx.org.checks.delete(c.id);
        ctx.org.environments.delete(e.id);
        return noContent();
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/pipelines/checks/configurations",
      area: "checkConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const type = ctx.query.get("resourceType");
        const rid = ctx.query.get("resourceId");
        const expand = ctx.query.get("$expand") === "settings";
        const all = [...ctx.org.checks.values()].filter((c) => c.projectId === p.id && (type === null || type === "environment") && (rid === null || String(c.envId) === rid));
        return { status: 200, body: { count: all.length, value: all.map((c) => checkView(ctx.org, c, expand)) } };
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/pipelines/checks/configurations",
      area: "checkConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const b = ctx.body ?? {};
        if (!b.type || !KNOWN_TYPE_IDS.has(b.type.id)) return badRequest("The check type is not one the mock knows.");
        if (b.resource?.type !== "environment") return badRequest("The mock holds checks on environments only.");
        const env = findEnv(ctx.org, p, String(b.resource.id));
        if (!env) return notFound(`Environment ${b.resource.id} does not exist.`);
        if (b.timeout !== undefined && !Number.isInteger(b.timeout)) return badRequest("timeout must be an integer number of minutes.");
        return ok(checkView(ctx.org, addCheck(ctx.org, p, env, { type: b.type, settings: b.settings, timeout: b.timeout }), true));
      },
    },
    {
      method: "PATCH",
      path: "{project}/_apis/pipelines/checks/configurations/{id}",
      area: "checkConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = checkOr404(ctx, p);
        if (!c) return notFound(`Check configuration ${ctx.params.id} does not exist.`);
        const b = ctx.body ?? {};
        if (b.settings !== undefined) c.settings = structuredClone(b.settings);
        if (b.timeout !== undefined) c.timeout = b.timeout;
        return ok(checkView(ctx.org, c, true));
      },
    },
    {
      method: "DELETE",
      path: "{project}/_apis/pipelines/checks/configurations/{id}",
      area: "checkConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = checkOr404(ctx, p);
        if (!c) return notFound(`Check configuration ${ctx.params.id} does not exist.`);
        ctx.org.checks.delete(c.id);
        return noContent();
      },
    },
  ],
};
