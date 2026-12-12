/**
 * Policy types and configurations, shaped as `PolicyType` and
 * `PolicyConfiguration` in the 7.1 reference:
 *
 *   GET    {project}/_apis/policy/types                          list
 *   GET    {project}/_apis/policy/configurations                 list ($top and continuationToken)
 *   GET    {project}/_apis/policy/configurations/{configurationId}
 *   POST   {project}/_apis/policy/configurations                 create
 *   PUT    {project}/_apis/policy/configurations/{configurationId}   update: the whole configuration
 *   DELETE {project}/_apis/policy/configurations/{configurationId}   204
 *
 * As the reference's samples show, a scope's `matchKind` is accepted in any
 * case and returned capitalised (`Exact`, `Prefix`, `DefaultBranch`), and
 * settings keep the keys they were written with. The type ids are the ones
 * the reference's samples use; the warden reads them from the list.
 *
 * A branch policy's scope entry must carry `refName`, null for a
 * default-branch scope: the service refuses one without the property with a
 * 400 (TF402457) and reads a default-branch scope back as
 * `{ refName: null, matchKind: "DefaultBranch", repositoryId: null }`. The
 * repository-wide types (the ones in `REPOSITORY_TYPES`) take no branch.
 *
 * Seed shape: `projects: { Name: { policies: [{ type: "Build", settings: { ... },
 * scope: [{ repo?: "api", refName?, matchKind? }], isEnabled?, isBlocking?,
 * isEnterpriseManaged?, isDeleted? }] } }`, the type by display name and the
 * repository by name.
 */

import { badRequest, list, noContent, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

export const POLICY_TYPES = [
  { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", displayName: "Minimum number of reviewers", description: "This policy will ensure that a minimum number of reviewers have approved a pull request before completion." },
  { id: "0609b952-1397-4640-95ec-e00a01b2c241", displayName: "Build", description: "This policy will require a successful build has been performed before updating protected refs." },
  { id: "fd2167ab-b0be-447a-8ec8-39368250530e", displayName: "Required reviewers", description: "This policy will ensure that required reviewers are added for modified files matching specified patterns." },
  { id: "c6a1889d-b943-4856-b76f-9e46bb6b0df2", displayName: "Comment requirements", description: "Check if the pull request has any active comments" },
  { id: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e", displayName: "Work item linking", description: "This policy encourages developers to link commits to work items." },
  { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab", displayName: "Require a merge strategy", description: "This policy ensures that pull requests use a consistent merge strategy." },
  { id: "cbdc66da-9728-4af8-aada-9a5a32e4a226", displayName: "Status", description: "This policy will require a successful status to be posted before updating protected refs." },
  { id: "7ed39669-655c-494e-b4a0-a08b4da0fcce", displayName: "Git repository settings", description: "Git repository settings" },
  { id: "2e26e725-8201-4edd-8bf5-978563c34a80", displayName: "File size restriction", description: "Restricts the size of files that can be pushed." },
  { id: "001a79cf-fda1-4c4e-9e7c-bac40ee5ead8", displayName: "Path Length restriction", description: "Restricts the length of paths that can be pushed." },
  { id: "db2b9b4c-180d-4529-9701-01541d19f36b", displayName: "Reserved names restriction", description: "Restricts the names of files and folders that can be pushed." },
];

/** Types scoped to a repository rather than a branch: their scope entry needs no `refName`. */
const REPOSITORY_TYPES = new Set(["Git repository settings", "File size restriction", "Path Length restriction", "Reserved names restriction"]);
const isBranchType = (t) => t !== undefined && !REPOSITORY_TYPES.has(t.displayName);

const MISSING_REF_NAME = "TF402457: The settings for this policy are not correctly formatted. Error: Required property 'RefName' not found in JSON.";

const MATCH_KINDS = { exact: "Exact", prefix: "Prefix", defaultbranch: "DefaultBranch" };

const typeByName = (name) => POLICY_TYPES.find((t) => t.displayName.toLowerCase() === String(name).toLowerCase());
const typeById = (id) => POLICY_TYPES.find((t) => t.id === id);

function normaliseScope(scope, branch = false) {
  return scope.map((s) => {
    const out = { ...s };
    if (typeof s.matchKind === "string") out.matchKind = MATCH_KINDS[s.matchKind.toLowerCase()] ?? s.matchKind;
    if (!("repositoryId" in out)) out.repositoryId = null;
    if (branch && !("refName" in out)) out.refName = null;
    return out;
  });
}

function view(org, p, c) {
  const t = typeById(c.typeId);
  const base = `https://dev.azure.com/${org.name}`;
  return {
    createdDate: c.createdDate,
    isEnabled: c.isEnabled,
    isBlocking: c.isBlocking,
    isDeleted: c.isDeleted,
    ...(c.isEnterpriseManaged ? { isEnterpriseManaged: true } : {}),
    settings: c.settings,
    revision: c.revision,
    id: c.id,
    url: `${base}/${p.id}/_apis/policy/configurations/${c.id}`,
    type: { id: t.id, url: `${base}/${p.id}/_apis/policy/types/${t.id}`, displayName: t.displayName },
  };
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function findConfig(ctx, p) {
  const id = Number(ctx.params.configurationId);
  return ctx.org.policies.find((c) => c.projectId === p.id && c.id === id);
}

/** Check and store a configuration body; an error response when the body is not one the service takes. */
function accept(org, body, into) {
  const b = body ?? {};
  const typeId = b.type?.id;
  if (!typeById(typeId)) return badRequest(`The policy type ${typeId} does not exist.`);
  const settings = { ...(b.settings ?? {}) };
  if (!Array.isArray(settings.scope) || settings.scope.length === 0) return badRequest("A policy configuration needs settings.scope.");
  for (const s of settings.scope) {
    if (s.repositoryId && ![...org.repos.values()].some((r) => r.id === s.repositoryId)) return badRequest(`The repository ${s.repositoryId} does not exist.`);
    if (isBranchType(typeById(typeId)) && (s === null || typeof s !== "object" || !("refName" in s))) return badRequest(MISSING_REF_NAME);
  }
  settings.scope = normaliseScope(settings.scope);
  // The service keeps only the merge types that are allowed: a false one is not stored.
  if (typeById(typeId).displayName === "Require a merge strategy") {
    for (const k of Object.keys(settings)) if (settings[k] === false) delete settings[k];
  }
  Object.assign(into, {
    typeId,
    isEnabled: b.isEnabled ?? true,
    isBlocking: b.isBlocking ?? false,
    settings,
  });
  return undefined;
}

function seedScope(org, project, scope) {
  return (scope ?? [{}]).map((s) => {
    const out = { ...s };
    delete out.repo;
    out.repositoryId = s.repo ? [...org.repos.values()].find((r) => r.projectId === project.id && r.name.toLowerCase() === s.repo.toLowerCase()).id : null;
    return out;
  });
}

function create(org, project, ctx, c) {
  const config = {
    id: org.nextPolicyId++,
    projectId: project.id,
    typeId: typeByName(c.type).id,
    isEnabled: c.isEnabled ?? true,
    isBlocking: c.isBlocking ?? true,
    isDeleted: c.isDeleted ?? false,
    isEnterpriseManaged: c.isEnterpriseManaged === true,
    settings: { ...(c.settings ?? {}), scope: normaliseScope(seedScope(org, project, c.scope), isBranchType(typeByName(c.type))) },
    revision: 1,
    createdDate: ctx.now(),
  };
  org.policies.push(config);
  return config;
}

export default {
  name: "policies",

  init(org) {
    org.policies = [];
    org.nextPolicyId = 1;
  },

  seed(org, orgSeed, ctx) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const c of p.policies ?? []) create(org, project, ctx, c);
    }
  },

  /**
   * Out-of-band change, on the first configuration of the type (by display
   * name) in the project, on `repo` when given:
   *   `{ area: "policies", org, project, type, repo?, set: { isEnabled?, isBlocking?, settings? } }`   settings merged
   *   `{ area: "policies", org, project, type, repo?, delete: true }`
   *   `{ area: "policies", org, project, create: { type, scope, settings, ... } }`
   */
  change(org, body, ctx) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    if (body.create) return { status: 200, body: view(org, project, create(org, project, ctx, body.create)) };
    const t = typeByName(body.type);
    const repoId = body.repo ? [...org.repos.values()].find((r) => r.projectId === project.id && r.name.toLowerCase() === body.repo.toLowerCase())?.id : null;
    const c = org.policies.find((x) => x.projectId === project.id && x.typeId === t?.id && (x.settings.scope?.[0]?.repositoryId ?? null) === repoId);
    if (!c) return { status: 404, body: { message: `no ${body.type} configuration in ${body.project}` } };
    if (body.delete) {
      org.policies = org.policies.filter((x) => x !== c);
      return { status: 204 };
    }
    const set = body.set ?? {};
    if ("isEnabled" in set) c.isEnabled = set.isEnabled;
    if ("isBlocking" in set) c.isBlocking = set.isBlocking;
    if (set.settings) Object.assign(c.settings, set.settings);
    c.revision++;
    return { status: 200, body: view(org, project, c) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/policy/types",
      area: "policyTypes",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const base = `https://dev.azure.com/${ctx.org.name}/${p.id}/_apis/policy/types`;
        return list(ctx, POLICY_TYPES.map((t) => ({ ...t, url: `${base}/${t.id}` })));
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/policy/configurations",
      area: "policyConfigurations",
      paging: { continuation: true },
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        return list(ctx, ctx.org.policies.filter((c) => c.projectId === p.id).map((c) => view(ctx.org, p, c)));
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/policy/configurations/{configurationId}",
      area: "policyConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = findConfig(ctx, p);
        return c ? ok(view(ctx.org, p, c)) : notFound(`Policy configuration ${ctx.params.configurationId} does not exist.`);
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/policy/configurations",
      area: "policyConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = { id: ctx.org.nextPolicyId, projectId: p.id, isDeleted: false, isEnterpriseManaged: false, revision: 1, createdDate: ctx.now() };
        const refused = accept(ctx.org, ctx.body, c);
        if (refused) return refused;
        ctx.org.nextPolicyId++;
        ctx.org.policies.push(c);
        return ok(view(ctx.org, p, c));
      },
    },
    {
      method: "PUT",
      path: "{project}/_apis/policy/configurations/{configurationId}",
      area: "policyConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = findConfig(ctx, p);
        if (!c) return notFound(`Policy configuration ${ctx.params.configurationId} does not exist.`);
        if (c.isEnterpriseManaged) return { status: 403, body: { message: "Editing this policy needs the Manage Enterprise Policies permission." } };
        const next = { ...c };
        const refused = accept(ctx.org, ctx.body, next);
        if (refused) return refused;
        Object.assign(c, next, { revision: c.revision + 1 });
        return ok(view(ctx.org, p, c));
      },
    },
    {
      method: "DELETE",
      path: "{project}/_apis/policy/configurations/{configurationId}",
      area: "policyConfigurations",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const c = findConfig(ctx, p);
        if (!c) return notFound(`Policy configuration ${ctx.params.configurationId} does not exist.`);
        if (c.isEnterpriseManaged) return { status: 403, body: { message: "Deleting this policy needs the Manage Enterprise Policies permission." } };
        ctx.org.policies = ctx.org.policies.filter((x) => x !== c);
        return noContent();
      },
    },
  ],
};
