/**
 * Variable groups, shaped as `VariableGroup` in the 7.1 reference:
 *
 *   GET    {project}/_apis/distributedtask/variablegroups              list the groups the project holds or is shared into
 *   GET    {project}/_apis/distributedtask/variablegroups/{groupId}    one group
 *   POST   _apis/distributedtask/variablegroups                        add; the body names the projects in variableGroupProjectReferences
 *   PUT    _apis/distributedtask/variablegroups/{groupId}              update: replaces the whole group
 *   DELETE _apis/distributedtask/variablegroups/{groupId}?projectIds=  remove the group from those projects; it is gone when none is left
 *
 * The service never returns a secret's value: it comes back as
 * `{ value: null, isSecret: true }`. A PUT that sends a secret with a null
 * value keeps the stored value; one that sends a value replaces it (counted in
 * `secretWrites`, so a test can see whether a run rewrote a secret). A variable
 * the PUT leaves out is removed, which is what makes the update whole-group.
 *
 * A group with a `type` other than `Vsts` stands for a Key Vault link.
 *
 * As the service does, the description lives on each project reference
 * (`variableGroupProjectReferences[].description`). A project-scoped read
 * reports the description of that project's reference, null when the
 * reference has none. The top-level `description` of a POST or PUT is
 * ignored. The list returns `variableGroupProjectReferences` as null; a read
 * by id carries them.
 */

import { badRequest, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

/** The group as a read in `projectId` returns it; `listed` leaves out the references, as the list does. */
function view(org, g, projectId = g.projectIds[0], listed = false) {
  const variables = {};
  for (const [k, v] of Object.entries(g.variables)) {
    variables[k] = v.isSecret ? { value: null, isSecret: true, ...(v.isReadOnly ? { isReadOnly: true } : {}) } : { value: v.value, ...(v.isReadOnly ? { isReadOnly: true } : {}) };
  }
  const refs = g.projectIds.map((pid) => {
    const p = org.projects.get(pid);
    return { name: g.name, description: g.descriptions[pid] ?? null, projectReference: { id: p.id, name: p.name } };
  });
  return {
    id: g.id,
    type: g.type,
    name: g.name,
    description: g.descriptions[projectId] ?? null,
    isShared: g.projectIds.length > 1,
    providerData: g.providerData,
    variables,
    variableGroupProjectReferences: listed ? null : refs,
    createdOn: "2024-01-01T00:00:00Z",
    modifiedOn: "2024-01-01T00:00:00Z",
  };
}

const find = (org, id) => org.variableGroups.get(Number(id));
const named = (org, project, name, except) =>
  [...org.variableGroups.values()].find((g) => g.id !== except && g.projectIds.includes(project.id) && g.name.toLowerCase() === String(name).toLowerCase());

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function variablesOf(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw ?? {})) out[k] = { value: v.value ?? null, isSecret: v.isSecret === true, isReadOnly: v.isReadOnly === true };
  return out;
}

/** The projects the references name, and the description each reference carries (null when it has none). */
function projectsOf(org, refs, fallback) {
  const ids = [];
  const descriptions = {};
  for (const r of refs ?? []) {
    const p = findProject(org, r.projectReference?.id ?? r.projectReference?.name);
    if (!p) return { error: `The project ${r.projectReference?.name ?? r.projectReference?.id} does not exist.` };
    if (!ids.includes(p.id)) ids.push(p.id);
    descriptions[p.id] = typeof r.description === "string" ? r.description : null;
  }
  return ids.length > 0 ? { ids, descriptions } : { ids: fallback, descriptions: undefined };
}

export default {
  name: "variableGroups",

  init(org) {
    org.variableGroups = new Map();
    org.variableGroupSeq = 0;
  },

  /**
   * Seed shape: `projects: { Name: { variableGroups: { name: { description?, type?, variables: { a: { value, isSecret?, isReadOnly? } }, sharedWith?: ["Other"] } } } }`.
   */
  seed(org, orgSeed) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const [name, g] of Object.entries(p.variableGroups ?? {})) {
        if (named(org, project, name)) continue;
        const projectIds = [project.id, ...(g.sharedWith ?? []).map((n) => findProject(org, n).id)];
        const id = ++org.variableGroupSeq;
        org.variableGroups.set(id, {
          id,
          name,
          descriptions: Object.fromEntries(projectIds.map((pid) => [pid, g.description ?? null])),
          type: g.type ?? "Vsts",
          providerData: g.providerData ?? null,
          variables: variablesOf(g.variables),
          projectIds,
          secretWrites: 0,
        });
      }
    }
  },

  /**
   * Out-of-band change:
   *   `{ area: "variableGroups", org, project, group, set: { description?, name? }, variables?: { a: { value, isSecret? } }, removeVariables?: ["a"] }`
   *     (`description` is set on the reference of `project`)
   *   `{ area: "variableGroups", org, project, group, delete: true }`
   *   `{ area: "variableGroups", org, project, create: { name, ...seed shape } }`
   *   `{ area: "variableGroups", org, project, group, read: true }` answers with the stored secrets and `secretWrites`
   */
  change(org, body, ctx) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    if (body.create) {
      this.seed(org, { projects: { [body.project]: { variableGroups: { [body.create.name]: body.create } } } }, ctx);
      return { status: 201, body: { ok: true } };
    }
    const g = named(org, project, body.group ?? "");
    if (!g) return { status: 404, body: { message: `no variable group ${body.group}` } };
    if (body.read) {
      const secrets = Object.fromEntries(Object.entries(g.variables).filter(([, v]) => v.isSecret).map(([k, v]) => [k, v.value]));
      return { status: 200, body: { secrets, secretWrites: g.secretWrites, projects: g.projectIds.length } };
    }
    if (body.delete) {
      org.variableGroups.delete(g.id);
      return { status: 204 };
    }
    const set = body.set ?? {};
    for (const k of ["name", "type"]) if (k in set) g[k] = set[k];
    if ("description" in set) g.descriptions[project.id] = set.description;
    Object.assign(g.variables, variablesOf(body.variables));
    for (const k of body.removeVariables ?? []) delete g.variables[k];
    return { status: 200, body: view(org, g, project.id) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/distributedtask/variablegroups",
      area: "variableGroups",
      paging: { continuation: true },
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const name = ctx.query.get("groupName");
        const groups = [...ctx.org.variableGroups.values()].filter((g) => g.projectIds.includes(p.id) && (name === null || g.name.toLowerCase() === name.toLowerCase()));
        return list(ctx, groups.map((g) => view(ctx.org, g, p.id, true)));
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/distributedtask/variablegroups/{groupId}",
      area: "variableGroups",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const g = find(ctx.org, ctx.params.groupId);
        return g && g.projectIds.includes(p.id) ? ok(view(ctx.org, g, p.id)) : notFound(`Variable group ${ctx.params.groupId} not found.`);
      },
    },
    {
      method: "POST",
      path: "_apis/distributedtask/variablegroups",
      area: "variableGroups",
      handle(ctx) {
        const b = ctx.body ?? {};
        if (typeof b.name !== "string" || b.name === "") return badRequest("A variable group name is required.");
        if (!b.variables || Object.keys(b.variables).length === 0) return badRequest("A variable group needs at least one variable.");
        const { ids, descriptions, error } = projectsOf(ctx.org, b.variableGroupProjectReferences, []);
        if (error) return badRequest(error);
        if (ids.length === 0) return badRequest("variableGroupProjectReferences must name a project.");
        for (const pid of ids) if (named(ctx.org, ctx.org.projects.get(pid), b.name)) return { status: 409, body: { message: `A variable group named ${b.name} already exists.` } };
        const id = ++ctx.org.variableGroupSeq;
        const g = { id, name: b.name, descriptions, type: b.type ?? "Vsts", providerData: b.providerData ?? null, variables: variablesOf(b.variables), projectIds: ids, secretWrites: 0 };
        g.secretWrites = Object.values(g.variables).filter((v) => v.isSecret).length;
        ctx.org.variableGroups.set(id, g);
        return ok(view(ctx.org, g));
      },
    },
    {
      method: "PUT",
      path: "_apis/distributedtask/variablegroups/{groupId}",
      area: "variableGroups",
      handle(ctx) {
        const g = find(ctx.org, ctx.params.groupId);
        if (!g) return notFound(`Variable group ${ctx.params.groupId} not found.`);
        const b = ctx.body ?? {};
        if (typeof b.name !== "string" || b.name === "") return badRequest("A variable group name is required.");
        if (!b.variables || Object.keys(b.variables).length === 0) return badRequest("A variable group needs at least one variable.");
        const { ids, descriptions, error } = projectsOf(ctx.org, b.variableGroupProjectReferences, g.projectIds);
        if (error) return badRequest(error);
        const variables = {};
        for (const [k, v] of Object.entries(b.variables)) {
          const old = g.variables[k];
          if (v.isSecret === true && (v.value === null || v.value === undefined)) {
            // A secret sent back without a value keeps what is stored. A variable that was not secret has nothing to keep.
            variables[k] = { value: old?.isSecret ? old.value : null, isSecret: true, isReadOnly: v.isReadOnly === true };
          } else {
            if (v.isSecret === true) g.secretWrites += 1;
            variables[k] = { value: v.value ?? null, isSecret: v.isSecret === true, isReadOnly: v.isReadOnly === true };
          }
        }
        g.name = b.name;
        if (descriptions) g.descriptions = descriptions;
        g.variables = variables;
        g.projectIds = ids;
        return ok(view(ctx.org, g));
      },
    },
    {
      method: "DELETE",
      path: "_apis/distributedtask/variablegroups/{groupId}",
      area: "variableGroups",
      handle(ctx) {
        const g = find(ctx.org, ctx.params.groupId);
        if (!g) return notFound(`Variable group ${ctx.params.groupId} not found.`);
        const raw = ctx.query.get("projectIds");
        if (raw === null || raw === "") return badRequest("projectIds is required.");
        const drop = raw.split(",").map((s) => s.trim().toLowerCase());
        g.projectIds = g.projectIds.filter((pid) => !drop.includes(pid));
        if (g.projectIds.length === 0) ctx.org.variableGroups.delete(g.id);
        return noContent();
      },
    },
  ],
};
