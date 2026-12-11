/**
 * Git repositories, shaped as `GitRepository` in the 7.1 reference:
 *
 *   GET    {project}/_apis/git/repositories              list (no paging parameter documented)
 *   GET    _apis/git/repositories                        list across the organization
 *   GET    {project}/_apis/git/repositories/{repositoryId}   by id or name
 *   POST   {project}/_apis/git/repositories              create, body { name, project: { id } }
 *   PATCH  {project}/_apis/git/repositories/{repositoryId}   update name, defaultBranch, isDisabled
 *   DELETE {project}/_apis/git/repositories/{repositoryId}
 *
 * Update and delete take the repository id (a UUID), as the reference says.
 */

import { badRequest, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

function repoView(org, r) {
  const p = org.projects.get(r.projectId);
  const base = `https://dev.azure.com/${org.name}`;
  const view = {
    id: r.id,
    name: r.name,
    url: `${base}/${p.id}/_apis/git/repositories/${r.id}`,
    project: { id: p.id, name: p.name, url: `${base}/_apis/projects/${p.id}`, state: p.state, visibility: p.visibility },
    size: r.size,
    remoteUrl: `${base}/${encodeURIComponent(p.name)}/_git/${encodeURIComponent(r.name)}`,
    sshUrl: `git@ssh.dev.azure.com:v3/${org.name}/${encodeURIComponent(p.name)}/${encodeURIComponent(r.name)}`,
    webUrl: `${base}/${encodeURIComponent(p.name)}/_git/${encodeURIComponent(r.name)}`,
    isDisabled: r.isDisabled,
    isInMaintenance: false,
    isFork: false,
  };
  // An empty repository has no default branch; the reference's sample omits it.
  if (r.defaultBranch) view.defaultBranch = r.defaultBranch;
  return view;
}

function findRepo(org, project, idOrName) {
  const key = decodeURIComponent(idOrName).toLowerCase();
  for (const r of org.repos.values()) {
    if (project && r.projectId !== project.id) continue;
    if (r.id === key || r.name.toLowerCase() === key) return r;
  }
  return undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function update(ctx, project) {
  const id = ctx.params.repositoryId;
  if (!UUID.test(id)) return badRequest(`The repository id ${id} is not a GUID.`);
  const r = findRepo(ctx.org, project, id);
  if (!r) return notFound(`TF401019: The Git repository with name or identifier ${id} does not exist or you do not have permissions for the operation you are attempting.`);
  const b = ctx.body ?? {};
  if (typeof b.name === "string") r.name = b.name;
  if (typeof b.defaultBranch === "string") r.defaultBranch = b.defaultBranch;
  if (typeof b.isDisabled === "boolean") r.isDisabled = b.isDisabled;
  return ok(repoView(ctx.org, r));
}

export default {
  name: "repositories",

  init(org) {
    org.repos = new Map();
  },

  /** Seed shape: `projects: { Name: { repos: { api: { defaultBranch?, isDisabled? } } } }`. */
  seed(org, orgSeed, ctx) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const [name, r] of Object.entries(p.repos ?? {})) {
        if (findRepo(org, project, name)) continue;
        const id = ctx.newId();
        org.repos.set(id, {
          id,
          name,
          projectId: project.id,
          defaultBranch: r.defaultBranch === undefined ? "refs/heads/main" : r.defaultBranch,
          isDisabled: r.isDisabled ?? false,
          size: r.size ?? 0,
        });
      }
    }
  },

  /**
   * Out-of-band change:
   *   `{ area: "repositories", org, project, repo, set: { defaultBranch?, name?, isDisabled? } }`
   *   `{ area: "repositories", org, project, repo, delete: true }`
   *   `{ area: "repositories", org, project, create: { name, defaultBranch? } }`
   */
  change(org, body, ctx) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    if (body.create) {
      const id = ctx.newId();
      org.repos.set(id, { id, name: body.create.name, projectId: project.id, defaultBranch: body.create.defaultBranch ?? "refs/heads/main", isDisabled: false, size: 0 });
      return { status: 201, body: repoView(org, org.repos.get(id)) };
    }
    const r = findRepo(org, project, body.repo ?? "");
    if (!r) return { status: 404, body: { message: `no repository ${body.repo}` } };
    if (body.delete) {
      org.repos.delete(r.id);
      return { status: 204 };
    }
    const set = body.set ?? {};
    for (const k of ["name", "defaultBranch", "isDisabled"]) if (k in set) r[k] = set[k];
    return { status: 200, body: repoView(org, r) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/git/repositories",
      area: "repositories",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        return list(ctx, [...ctx.org.repos.values()].filter((r) => r.projectId === p.id).map((r) => repoView(ctx.org, r)));
      },
    },
    {
      method: "GET",
      path: "_apis/git/repositories",
      area: "repositories",
      handle(ctx) {
        return list(ctx, [...ctx.org.repos.values()].map((r) => repoView(ctx.org, r)));
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/git/repositories/{repositoryId}",
      area: "repositories",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const r = findRepo(ctx.org, p, ctx.params.repositoryId);
        return r ? ok(repoView(ctx.org, r)) : notFound(`TF401019: The Git repository with name or identifier ${ctx.params.repositoryId} does not exist or you do not have permissions for the operation you are attempting.`);
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/git/repositories",
      area: "repositories",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const name = ctx.body?.name;
        if (typeof name !== "string" || name === "") return badRequest("A repository name is required.");
        if (findRepo(ctx.org, p, name)) return error409(name);
        const id = ctx.newId();
        ctx.org.repos.set(id, { id, name, projectId: p.id, defaultBranch: undefined, isDisabled: false, size: 0 });
        return ok(repoView(ctx.org, ctx.org.repos.get(id)), 201);
      },
    },
    {
      method: "PATCH",
      path: "{project}/_apis/git/repositories/{repositoryId}",
      area: "repositories",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        return res ?? update(ctx, p);
      },
    },
    {
      method: "PATCH",
      path: "_apis/git/repositories/{repositoryId}",
      area: "repositories",
      handle: (ctx) => update(ctx, undefined),
    },
    {
      method: "DELETE",
      path: "{project}/_apis/git/repositories/{repositoryId}",
      area: "repositories",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const r = UUID.test(ctx.params.repositoryId) ? findRepo(ctx.org, p, ctx.params.repositoryId) : undefined;
        if (!r) return notFound(`TF401019: The Git repository with name or identifier ${ctx.params.repositoryId} does not exist.`);
        ctx.org.repos.delete(r.id);
        return noContent();
      },
    },
  ],
};

function error409(name) {
  return { status: 409, body: { message: `TF400948: A Git repository with the name ${name} already exists.` } };
}
