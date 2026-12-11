/**
 * Pipeline permissions, shaped as `ResourcePipelinePermissions` in the 7.1
 * reference (approvalsandchecks/pipeline-permissions), a preview API:
 *
 *   GET   {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}   read
 *   PATCH {project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}   body { allPipelines?, pipelines? }
 *
 * `resourceType` is one of `endpoint`, `environment`, `variablegroup`, `queue`
 * and `repository` (the values the azuredevops Terraform provider accepts);
 * anything else is a 400. A repository's id is `{projectId}.{repositoryId}`.
 * A PATCH sets `allPipelines.authorized` when it carries it and, for each
 * entry of `pipelines`, authorizes or de-authorizes that definition; an id that
 * is not a build definition of the project is a 400. A resource nobody has
 * written starts closed: allPipelines false and no pipeline.
 *
 * Out-of-band change:
 *   `{ area: "pipelinePermissions", org, project, type, resource: "name", set: { allPipelines?: boolean, pipelines?: ["definition name"] } }`
 * finds the resource by name (a repository by repository name) and replaces
 * the fields given in `set`. `{ ..., read: true }` answers with the stored state.
 */

import { badRequest, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

const TYPES = ["endpoint", "environment", "variablegroup", "queue", "repository"];

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

const keyOf = (project, type, id) => `${project.id}|${type}|${String(id).toLowerCase()}`;

function stateOf(org, project, type, id) {
  const key = keyOf(project, type, id);
  let s = org.pipelinePermissions.get(key);
  if (!s) org.pipelinePermissions.set(key, (s = { all: false, pipelines: new Set() }));
  return s;
}

function view(type, id, s) {
  return {
    resource: { type, id: String(id) },
    allPipelines: { authorized: s.all },
    pipelines: [...s.pipelines].sort((a, b) => a - b).map((pid) => ({ id: pid, authorized: true, authorizedOn: "2024-01-01T00:00:00Z" })),
  };
}

const definitionsOf = (org, project) => org.definitions.filter((d) => d.projectId === project.id);

/** The id the API addresses a resource by, found from its name. */
function resourceId(org, project, type, name) {
  const lower = String(name).toLowerCase();
  if (type === "endpoint") return [...org.endpoints.values()].find((e) => e.name.toLowerCase() === lower && e.refs.some((r) => r.projectId === project.id))?.id;
  if (type === "environment") return [...org.environments.values()].find((e) => e.projectId === project.id && e.name.toLowerCase() === lower)?.id;
  if (type === "variablegroup") return [...org.variableGroups.values()].find((g) => g.projectIds.includes(project.id) && g.name.toLowerCase() === lower)?.id;
  if (type === "queue") return [...org.queues.values()].find((q) => q.projectId === project.id && q.name.toLowerCase() === lower)?.id;
  if (type === "repository") {
    const r = [...org.repos.values()].find((x) => x.projectId === project.id && x.name.toLowerCase() === lower);
    return r === undefined ? undefined : `${project.id}.${r.id}`;
  }
  return undefined;
}

export default {
  name: "pipelinePermissions",

  init(org) {
    org.pipelinePermissions = new Map();
  },

  change(org, body) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    const id = resourceId(org, project, body.type, body.resource);
    if (id === undefined) return { status: 404, body: { message: `no ${body.type} ${body.resource}` } };
    const s = stateOf(org, project, body.type, id);
    if (body.read) return { status: 200, body: view(body.type, id, s) };
    const set = body.set ?? {};
    if ("allPipelines" in set) s.all = set.allPipelines === true;
    if ("pipelines" in set) {
      s.pipelines = new Set();
      for (const name of set.pipelines) {
        const d = definitionsOf(org, project).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
        if (!d) return { status: 404, body: { message: `no pipeline ${name}` } };
        s.pipelines.add(d.id);
      }
    }
    return { status: 200, body: view(body.type, id, s) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}",
      area: "pipelinePermissions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const type = ctx.params.resourceType.toLowerCase();
        if (!TYPES.includes(type)) return badRequest(`The resource type ${ctx.params.resourceType} is not supported.`);
        const id = decodeURIComponent(ctx.params.resourceId);
        return ok(view(type, id, stateOf(ctx.org, p, type, id)));
      },
    },
    {
      method: "PATCH",
      path: "{project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}",
      area: "pipelinePermissions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const type = ctx.params.resourceType.toLowerCase();
        if (!TYPES.includes(type)) return badRequest(`The resource type ${ctx.params.resourceType} is not supported.`);
        const id = decodeURIComponent(ctx.params.resourceId);
        const s = stateOf(ctx.org, p, type, id);
        const body = ctx.body ?? {};
        const known = new Set(definitionsOf(ctx.org, p).map((d) => d.id));
        for (const e of body.pipelines ?? []) if (!known.has(e.id)) return badRequest(`The pipeline ${e.id} does not exist in project ${p.name}.`);
        if (body.allPipelines && typeof body.allPipelines.authorized === "boolean") s.all = body.allPipelines.authorized;
        for (const e of body.pipelines ?? []) {
          if (e.authorized === true) s.pipelines.add(e.id);
          else s.pipelines.delete(e.id);
        }
        return ok(view(type, id, s));
      },
    },
  ],
};
