/**
 * Service endpoints, shaped as `ServiceEndpoint` in the 7.1 reference:
 *
 *   GET    {project}/_apis/serviceendpoint/endpoints             list (the only project-scoped route); `includeFailed`
 *                                                                 brings in connections that are not ready
 *   POST   _apis/serviceendpoint/endpoints                       create, body names the projects it is shared into
 *   PUT    _apis/serviceendpoint/endpoints/{endpointId}          update
 *   PATCH  _apis/serviceendpoint/endpoints/{endpointId}          share: body is a list of project references
 *   DELETE _apis/serviceendpoint/endpoints/{endpointId}?projectIds=   remove from the listed projects; the last
 *                                                                 reference deletes the endpoint; `deep` is refused here
 *
 * The service never returns a secret: a parameter whose name reads as one
 * (key, password, secret, token, certificate) comes back as null. An update
 * that sends null for such a parameter keeps the stored value, and one that
 * sends a value replaces it, so a test can see whether a run rewrote a secret
 * (`secretWrites` in the change answer, and `storedSecret`).
 *
 * As the service does, the description lives on each project reference
 * (`serviceEndpointProjectReferences[].description`). The project list reports
 * the description of that project's reference, an empty string when it has
 * none. The top-level `description` of a POST or PUT is ignored; a PUT sets
 * the description of each reference it sends.
 */

import { badRequest, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

const SECRET_PARAMETER = /(key|password|secret|token|certificate)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The endpoint as a read in `projectId` returns it. */
function view(org, e, projectId = e.refs[0]?.projectId) {
  const parameters = {};
  for (const [k, v] of Object.entries(e.parameters)) parameters[k] = SECRET_PARAMETER.test(k) ? null : v;
  const out = {
    data: e.data,
    id: e.id,
    name: e.name,
    type: e.type,
    url: e.url,
    description: e.refs.find((r) => r.projectId === projectId)?.description ?? "",
    authorization: { parameters, scheme: e.scheme },
    isShared: e.refs.length > 1,
    isReady: e.isReady,
    owner: e.owner,
    serviceEndpointProjectReferences: e.refs.map((r) => ({
      projectReference: { id: r.projectId, name: org.projects.get(r.projectId)?.name },
      name: r.name,
      ...(typeof r.description === "string" ? { description: r.description } : {}),
    })),
  };
  if (e.operationStatus !== undefined) out.operationStatus = e.operationStatus;
  return out;
}

function refsFrom(org, list_) {
  const refs = [];
  for (const r of list_ ?? []) {
    const p = findProject(org, r?.projectReference?.id) ?? findProject(org, r?.projectReference?.name);
    if (!p) return { error: `project ${r?.projectReference?.id ?? r?.projectReference?.name} does not exist` };
    refs.push({ projectId: p.id, name: r.name, description: r.description });
  }
  return { refs };
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function endpointOr404(ctx) {
  const id = ctx.params.endpointId;
  const e = UUID.test(id) ? ctx.org.endpoints.get(id.toLowerCase()) : undefined;
  return e ? { e } : { res: notFound(`Service endpoint ${id} does not exist.`) };
}

function put(e, key, value) {
  if (value !== undefined) e[key] = value;
}

export default {
  name: "serviceEndpoints",

  init(org) {
    org.endpoints = new Map();
  },

  /**
   * Seed shape: `projects: { Name: { serviceEndpoints: { deploy: { type, url, description, scheme, parameters,
   * secrets, data, sharedWith: ["Other"], isReady, operationStatus } } } }`.
   */
  seed(org, orgSeed, ctx) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const [name, s] of Object.entries(p.serviceEndpoints ?? {})) {
        const id = ctx.newId();
        const refs = [project, ...(s.sharedWith ?? []).map((n) => findProject(org, n)).filter(Boolean)].map((x) => ({ projectId: x.id, name, description: s.description }));
        org.endpoints.set(id, {
          id,
          name,
          type: s.type ?? "generic",
          url: s.url ?? "https://example.invalid",
          scheme: s.scheme ?? "UsernamePassword",
          parameters: { ...(s.parameters ?? {}) },
          secretWrites: 0,
          data: { ...(s.data ?? {}) },
          owner: "library",
          isReady: s.isReady ?? true,
          operationStatus: s.operationStatus,
          refs,
        });
      }
    }
  },

  /**
   * Out-of-band change:
   *   `{ area: "serviceEndpoints", org, project, create: { name, type?, url?, ... } }`   same keys as a seed entry
   *   `{ area: "serviceEndpoints", org, project, endpoint, set: { url?, description?, scheme?, parameters?, data?, isReady?, operationStatus? } }`
   *     (`description` is set on the reference of `project`, or on every reference without one)
   *   `{ area: "serviceEndpoints", org, project, endpoint, delete: true }`
   *   `{ area: "serviceEndpoints", org, endpoint, project?, read: true }`   the stored secrets and counts, for a test
   */
  change(org, body, ctx) {
    const find = (project) => [...org.endpoints.values()].find((e) => e.name.toLowerCase() === String(body.endpoint ?? "").toLowerCase() && (!project || e.refs.some((r) => r.projectId === project.id)));
    if (body.create) {
      this.seed(org, { projects: { [body.project]: { serviceEndpoints: { [body.create.name]: body.create } } } }, ctx);
      return { status: 201, body: { ok: true } };
    }
    const e = find(body.project ? findProject(org, body.project) : undefined);
    if (!e) return { status: 404, body: { message: `no service endpoint ${body.endpoint}` } };
    if (body.read) return { status: 200, body: { secrets: e.parameters, secretWrites: e.secretWrites, refs: e.refs.length } };
    if (body.delete) {
      org.endpoints.delete(e.id);
      return { status: 204 };
    }
    const set = body.set ?? {};
    for (const k of ["url", "scheme", "isReady", "operationStatus"]) if (k in set) e[k] = set[k];
    if ("description" in set) {
      const project = body.project ? findProject(org, body.project) : undefined;
      for (const r of e.refs) if (!project || r.projectId === project.id) r.description = set.description;
    }
    Object.assign(e.parameters, set.parameters ?? {});
    Object.assign(e.data, set.data ?? {});
    return { status: 200, body: view(org, e) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/serviceendpoint/endpoints",
      area: "serviceEndpoints",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const failed = ctx.query.get("includeFailed") === "true";
        return list(
          ctx,
          [...ctx.org.endpoints.values()].filter((e) => e.refs.some((r) => r.projectId === p.id) && (failed || e.isReady !== false)).map((e) => view(ctx.org, e, p.id)),
        );
      },
    },
    {
      method: "POST",
      path: "_apis/serviceendpoint/endpoints",
      area: "serviceEndpoints",
      handle(ctx) {
        const b = ctx.body ?? {};
        if (typeof b.name !== "string" || b.name === "") return badRequest("A service endpoint name is required.");
        if (typeof b.type !== "string") return badRequest("A service endpoint type is required.");
        const { refs, error } = refsFrom(ctx.org, b.serviceEndpointProjectReferences);
        if (error) return badRequest(error);
        if (!refs || refs.length === 0) return badRequest("A service endpoint must name at least one project.");
        for (const e of ctx.org.endpoints.values()) {
          if (e.name.toLowerCase() === b.name.toLowerCase() && e.refs.some((r) => refs.some((x) => x.projectId === r.projectId))) {
            return { status: 409, body: { message: `Service connection with name ${b.name} already exists.` } };
          }
        }
        const id = ctx.newId();
        const e = {
          id,
          name: b.name,
          type: b.type,
          url: b.url ?? null,
          scheme: b.authorization?.scheme,
          parameters: { ...(b.authorization?.parameters ?? {}) },
          secretWrites: 0,
          data: { ...(b.data ?? {}) },
          owner: b.owner ?? "library",
          isReady: true,
          refs,
        };
        ctx.org.endpoints.set(id, e);
        return ok(view(ctx.org, e));
      },
    },
    {
      method: "PUT",
      path: "_apis/serviceendpoint/endpoints/{endpointId}",
      area: "serviceEndpoints",
      handle(ctx) {
        const { e, res } = endpointOr404(ctx);
        if (res) return res;
        const b = ctx.body ?? {};
        put(e, "name", b.name);
        put(e, "type", b.type);
        if ("url" in b) e.url = b.url;
        if (Array.isArray(b.serviceEndpointProjectReferences)) {
          const { refs, error } = refsFrom(ctx.org, b.serviceEndpointProjectReferences);
          if (error) return badRequest(error);
          for (const sent of refs) {
            const r = e.refs.find((x) => x.projectId === sent.projectId);
            if (r) r.description = sent.description;
          }
        }
        if (b.authorization) {
          put(e, "scheme", b.authorization.scheme);
          for (const [k, v] of Object.entries(b.authorization.parameters ?? {})) {
            if (v === null && SECRET_PARAMETER.test(k)) continue;
            if (SECRET_PARAMETER.test(k)) e.secretWrites += 1;
            e.parameters[k] = v;
          }
        }
        if (b.data) e.data = { ...b.data };
        for (const r of e.refs) r.name = e.name;
        return ok(view(ctx.org, e));
      },
    },
    {
      method: "PATCH",
      path: "_apis/serviceendpoint/endpoints/{endpointId}",
      area: "serviceEndpoints",
      handle(ctx) {
        const { e, res } = endpointOr404(ctx);
        if (res) return res;
        if (!Array.isArray(ctx.body)) return badRequest("The body must be a list of project references.");
        const { refs, error } = refsFrom(ctx.org, ctx.body);
        if (error) return badRequest(error);
        for (const r of refs) if (!e.refs.some((x) => x.projectId === r.projectId)) e.refs.push(r);
        return noContent();
      },
    },
    {
      method: "DELETE",
      path: "_apis/serviceendpoint/endpoints/{endpointId}",
      area: "serviceEndpoints",
      handle(ctx) {
        const { e, res } = endpointOr404(ctx);
        if (res) return res;
        const ids = (ctx.query.get("projectIds") ?? "").split(",").filter(Boolean);
        if (ids.length === 0) return badRequest("projectIds is required.");
        if (ctx.query.get("deep") !== null) return badRequest("The mock does not take deep: the warden never asks for the service principal to be deleted.");
        e.refs = e.refs.filter((r) => !ids.includes(r.projectId));
        if (e.refs.length === 0) ctx.org.endpoints.delete(e.id);
        return noContent();
      },
    },
  ],
};
