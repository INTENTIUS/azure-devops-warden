/**
 * Core projects: `GET _apis/projects` and `GET _apis/projects/{projectId}`,
 * shaped as `TeamProjectReference` in the 7.1 reference.
 *
 * The list documents `$top`, `$skip`, `continuationToken` and `stateFilter`,
 * so it pages either way. Project create (POST, 202) and update (PATCH, 200)
 * answer with an operation reference; the change is made when the operation
 * (see operations.mjs) succeeds. The update takes name, abbreviation and
 * description, as the reference says; `visibility` in the body is ignored.
 */

import { badRequest, error, list, notFound, ok } from "../http.mjs";
import { startOperation } from "./operations.mjs";

export function projectRef(org, p) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    url: `https://dev.azure.com/${org.name}/_apis/projects/${p.id}`,
    state: p.state,
    revision: p.revision,
    visibility: p.visibility,
    lastUpdateTime: p.lastUpdateTime,
  };
}

/** A project by id or by name, case-insensitively, as the reference's `{project}` segment accepts. */
export function findProject(org, idOrName) {
  if (idOrName === undefined) return undefined;
  const key = decodeURIComponent(idOrName).toLowerCase();
  for (const p of org.projects.values()) {
    if (p.id === key || p.name.toLowerCase() === key) return p;
  }
  return undefined;
}

export default {
  name: "projects",

  init(org) {
    org.projects = new Map();
  },

  /** Seed shape: `projects: { Name: { description?, visibility?, state? } }`. */
  seed(org, orgSeed, ctx) {
    for (const [name, p] of Object.entries(orgSeed.projects ?? {})) {
      if (findProject(org, name)) continue;
      const id = ctx.newId();
      org.projects.set(id, {
        id,
        name,
        description: p.description ?? "",
        visibility: p.visibility ?? "private",
        state: p.state ?? "wellFormed",
        revision: 1,
        lastUpdateTime: ctx.now(),
      });
    }
  },

  /** Out-of-band change: `{ area: "projects", org, project, set: { description } }`. */
  change(org, body, ctx) {
    const p = findProject(org, body.project);
    if (!p) return { status: 404, body: { message: `no project ${body.project}` } };
    Object.assign(p, pick(body.set ?? {}, ["description", "visibility", "state"]));
    p.revision += 1;
    p.lastUpdateTime = ctx.now();
    return { status: 200, body: projectRef(org, p) };
  },

  routes: [
    {
      method: "POST",
      path: "_apis/projects",
      area: "projects",
      handle(ctx) {
        const b = ctx.body ?? {};
        if (typeof b.name !== "string" || b.name === "") return badRequest("A project name is required.");
        if (findProject(ctx.org, b.name)) return error(409, `TF200019: The following project already exists on the Azure DevOps Server: ${b.name}.`, "ProjectAlreadyExistsException");
        const ref = startOperation(ctx.org, ctx, () => {
          if (findProject(ctx.org, b.name)) return;
          const id = ctx.newId();
          ctx.org.projects.set(id, {
            id,
            name: b.name,
            description: b.description ?? "",
            visibility: "private",
            state: "wellFormed",
            revision: 1,
            lastUpdateTime: ctx.now(),
          });
        });
        return ok(ref, 202);
      },
    },
    {
      method: "PATCH",
      path: "_apis/projects/{projectId}",
      area: "projects",
      handle(ctx) {
        const p = findProject(ctx.org, ctx.params.projectId);
        if (!p) return notFound(`TF200016: The following project does not exist: ${ctx.params.projectId}.`);
        const b = ctx.body ?? {};
        if (typeof b.name === "string" && b.name.toLowerCase() !== p.name.toLowerCase() && findProject(ctx.org, b.name)) {
          return error(409, `TF200019: The following project already exists on the Azure DevOps Server: ${b.name}.`, "ProjectAlreadyExistsException");
        }
        const ref = startOperation(ctx.org, ctx, () => {
          if (typeof b.name === "string") p.name = b.name;
          if (typeof b.description === "string") p.description = b.description;
          if (typeof b.abbreviation === "string") p.abbreviation = b.abbreviation;
          p.revision += 1;
          p.lastUpdateTime = ctx.now();
        });
        return ok(ref);
      },
    },
    {
      method: "GET",
      path: "_apis/projects",
      area: "projects",
      paging: { topSkip: true, continuation: true },
      handle(ctx) {
        const filter = (ctx.query.get("stateFilter") ?? "wellFormed").toLowerCase();
        const items = [...ctx.org.projects.values()]
          .filter((p) => filter === "all" || p.state.toLowerCase() === filter)
          .map((p) => projectRef(ctx.org, p));
        return list(ctx, items);
      },
    },
    {
      method: "GET",
      path: "_apis/projects/{projectId}",
      area: "projects",
      handle(ctx) {
        const p = findProject(ctx.org, ctx.params.projectId);
        return p ? ok(projectRef(ctx.org, p)) : notFound(`TF200016: The following project does not exist: ${ctx.params.projectId}.`);
      },
    },
  ],
};

function pick(obj, keys) {
  return Object.fromEntries(keys.filter((k) => k in obj).map((k) => [k, obj[k]]));
}
