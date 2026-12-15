/**
 * Build definitions, shaped as `BuildDefinitionReference` (the list) and
 * `BuildDefinition` (the rest) in the 7.1 reference (build/definitions):
 *
 *   GET    {project}/_apis/build/definitions                  list ($top, continuationToken, includeAllProperties)
 *   POST   {project}/_apis/build/definitions                  create
 *   GET    {project}/_apis/build/definitions/{definitionId}   get
 *   PUT    {project}/_apis/build/definitions/{definitionId}   update: the whole definition, whose revision must be the current one
 *   DELETE {project}/_apis/build/definitions/{definitionId}   delete
 *
 * The list is shallow unless `includeAllProperties=true`, as the reference
 * says; the full form carries `process` and `repository`. A YAML definition
 * has `process: { type: 2, yamlFilename }` and a classic one `process: { type: 1 }`.
 * The reference documents neither value; they are the client libraries'. The
 * mock does not look for the YAML file on the branch: the reference does not
 * say the service does.
 *
 * Seed shape: `projects: { Name: { pipelines: [{ name: "api-ci", path?: "\\ci", repo?: "api",
 * yamlFilename?: "/azure-pipelines.yml", defaultBranch?: "refs/heads/main", classic?: true }] } }`.
 */

import { badRequest, error, list, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

const YAML = 2;
const CLASSIC = 1;

function folderOf(path) {
  const trimmed = String(path ?? "").replace(/^\\+|\\+$/g, "");
  return trimmed === "" ? "\\" : `\\${trimmed}`;
}

function findRepo(org, project, idOrName) {
  const key = String(idOrName ?? "").toLowerCase();
  for (const r of org.repos?.values() ?? []) {
    if (r.projectId === project.id && (r.id === key || r.name.toLowerCase() === key)) return r;
  }
  return undefined;
}

const sameSpot = (a, name, path) => a.name.toLowerCase() === String(name).toLowerCase() && a.path.toLowerCase() === path.toLowerCase();

function add(org, project, spec) {
  const repo = spec.repo === undefined ? undefined : findRepo(org, project, spec.repo);
  const d = {
    id: org.nextDefinitionId++,
    name: spec.name,
    path: folderOf(spec.path),
    projectId: project.id,
    revision: 1,
    processType: spec.classic ? CLASSIC : YAML,
    yamlFilename: spec.classic ? undefined : (spec.yamlFilename ?? "/azure-pipelines.yml"),
    repo: repo === undefined ? undefined : { id: repo.id, name: repo.name, type: "TfsGit", defaultBranch: spec.defaultBranch },
  };
  org.definitions.push(d);
  return d;
}

function view(org, p, d, full) {
  const base = `https://dev.azure.com/${org.name}/${p.id}/_apis/build/Definitions`;
  const out = { id: d.id, name: d.name, path: d.path, type: "build", queueStatus: "enabled", revision: d.revision, url: `${base}/${d.id}`, project: { id: p.id, name: p.name } };
  if (!full) return out;
  out.quality = "definition";
  out.process = d.processType === YAML ? { type: YAML, yamlFilename: d.yamlFilename } : { type: d.processType };
  if (d.repo) {
    out.repository = { id: d.repo.id, name: d.repo.name, type: d.repo.type, url: `https://dev.azure.com/${org.name}/${p.id}/_git/${d.repo.name}` };
    if (d.repo.defaultBranch !== undefined) out.repository.defaultBranch = d.repo.defaultBranch;
  }
  return out;
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

function definitionOr404(ctx, p) {
  const d = ctx.org.definitions.find((x) => x.projectId === p.id && String(x.id) === String(ctx.params.definitionId));
  return d ? { d } : { res: notFound(`The definition with ID ${ctx.params.definitionId} does not exist.`) };
}

/** Read a body's process and repository into the stored shape, or say what is wrong with them. An update without a repository keeps the stored one. */
function readBody(org, p, b, existing) {
  if (typeof b?.name !== "string" || b.name === "") return { problem: "A definition name is required." };
  const processType = b.process?.type;
  if (processType !== YAML) return { problem: `The mock takes only YAML definitions (process type ${YAML}).` };
  if (typeof b.process.yamlFilename !== "string" || b.process.yamlFilename === "") return { problem: "A YAML definition needs process.yamlFilename." };
  if (b.repository === undefined && existing !== undefined) {
    return { fields: { name: b.name, path: folderOf(b.path), processType, yamlFilename: b.process.yamlFilename, repo: existing.repo } };
  }
  const repo = findRepo(org, p, b.repository?.id ?? "");
  if (!repo) return { problem: `The repository ${b.repository?.id ?? "(none)"} was not found in the project.` };
  return {
    fields: {
      name: b.name,
      path: folderOf(b.path),
      processType,
      yamlFilename: b.process.yamlFilename,
      repo: { id: repo.id, name: repo.name, type: "TfsGit", defaultBranch: b.repository.defaultBranch },
    },
  };
}

export default {
  name: "buildDefinitions",

  init(org) {
    org.definitions = [];
    org.nextDefinitionId = 1;
  },

  seed(org, orgSeed) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      for (const d of p.pipelines ?? []) {
        if (org.definitions.some((x) => x.projectId === project.id && sameSpot(x, d.name, folderOf(d.path)))) continue;
        add(org, project, d);
      }
    }
  },

  /**
   * Out-of-band change, all with `{ area: "buildDefinitions", org, project }`:
   *   `create: { name, path?, repo?, yamlFilename?, defaultBranch?, classic? }`   add a definition
   *   `pipeline: name, set: { name?, path?, yamlFilename?, defaultBranch?, repo? }`  change it, as an edit in the portal would
   *   `pipeline: name, delete: true`                                             delete it
   */
  change(org, body) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    if (body.create) return { status: 201, body: view(org, project, add(org, project, body.create), true) };
    const d = org.definitions.find((x) => x.projectId === project.id && x.name.toLowerCase() === String(body.pipeline ?? "").toLowerCase());
    if (!d) return { status: 404, body: { message: `no pipeline ${body.pipeline}` } };
    if (body.delete) {
      org.definitions = org.definitions.filter((x) => x !== d);
      return { status: 204 };
    }
    const set = body.set ?? {};
    if (set.name !== undefined) d.name = set.name;
    if (set.path !== undefined) d.path = folderOf(set.path);
    if (set.yamlFilename !== undefined) d.yamlFilename = set.yamlFilename;
    if (set.repo !== undefined) {
      const r = findRepo(org, project, set.repo);
      if (!r) return { status: 404, body: { message: `no repository ${set.repo}` } };
      d.repo = { id: r.id, name: r.name, type: "TfsGit", defaultBranch: d.repo?.defaultBranch };
    }
    if (set.defaultBranch !== undefined) d.repo = { ...(d.repo ?? {}), defaultBranch: set.defaultBranch };
    d.revision++;
    return { status: 200, body: view(org, project, d, true) };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/build/definitions",
      area: "buildDefinitions",
      paging: { continuation: true },
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const full = ctx.query.get("includeAllProperties") === "true";
        return list(
          ctx,
          ctx.org.definitions.filter((d) => d.projectId === p.id).map((d) => view(ctx.org, p, d, full)),
        );
      },
    },
    {
      method: "GET",
      path: "{project}/_apis/build/definitions/{definitionId}",
      area: "buildDefinitions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const { d, res: missing } = definitionOr404(ctx, p);
        return missing ?? ok(view(ctx.org, p, d, true));
      },
    },
    {
      method: "POST",
      path: "{project}/_apis/build/definitions",
      area: "buildDefinitions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const { fields, problem } = readBody(ctx.org, p, ctx.body);
        if (problem) return badRequest(problem);
        if (ctx.org.definitions.some((x) => x.projectId === p.id && sameSpot(x, fields.name, fields.path))) {
          return badRequest(`A definition named ${fields.name} already exists in folder ${fields.path}.`);
        }
        const d = { id: ctx.org.nextDefinitionId++, projectId: p.id, revision: 1, ...fields };
        ctx.org.definitions.push(d);
        return ok(view(ctx.org, p, d, true));
      },
    },
    {
      method: "PUT",
      path: "{project}/_apis/build/definitions/{definitionId}",
      area: "buildDefinitions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const { d, res: missing } = definitionOr404(ctx, p);
        if (missing) return missing;
        if (ctx.body?.revision !== d.revision) {
          return error(409, `The definition ${d.id} was updated by another client: revision ${ctx.body?.revision} is not the current revision ${d.revision}.`, "DefinitionUpdateConflictException");
        }
        const { fields, problem } = readBody(ctx.org, p, ctx.body, d);
        if (problem) return badRequest(problem);
        if (ctx.org.definitions.some((x) => x !== d && x.projectId === p.id && sameSpot(x, fields.name, fields.path))) {
          return badRequest(`A definition named ${fields.name} already exists in folder ${fields.path}.`);
        }
        Object.assign(d, fields);
        d.revision++;
        return ok(view(ctx.org, p, d, true));
      },
    },
    {
      method: "DELETE",
      path: "{project}/_apis/build/definitions/{definitionId}",
      area: "buildDefinitions",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const { d, res: missing } = definitionOr404(ctx, p);
        if (missing) return missing;
        ctx.org.definitions = ctx.org.definitions.filter((x) => x !== d);
        return { status: 200 };
      },
    },
  ],
};
