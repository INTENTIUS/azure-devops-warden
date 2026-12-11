/**
 * Build definitions, shaped as `BuildDefinitionReference` in the 7.1
 * reference (build/definitions/list). Only the list, which the policy cycles
 * read to turn a pipeline's name into its definition id:
 *
 *   GET {project}/_apis/build/definitions      list ($top and continuationToken)
 *
 * Seed shape: `projects: { Name: { pipelines: [{ name: "api-ci", path?: "\\ci" }] } }`.
 */

import { list, notFound } from "../http.mjs";
import { findProject } from "./projects.mjs";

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
        const path = d.path ?? "\\";
        if (org.definitions.some((x) => x.projectId === project.id && x.name === d.name && x.path === path)) continue;
        org.definitions.push({ id: org.nextDefinitionId++, name: d.name, path, projectId: project.id });
      }
    }
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/build/definitions",
      area: "buildDefinitions",
      paging: { continuation: true },
      handle(ctx) {
        const p = findProject(ctx.org, ctx.params.project);
        if (!p) return notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`);
        const base = `https://dev.azure.com/${ctx.org.name}/${p.id}/_apis/build/Definitions`;
        return list(
          ctx,
          ctx.org.definitions
            .filter((d) => d.projectId === p.id)
            .map((d) => ({ id: d.id, name: d.name, path: d.path, type: "build", queueStatus: "enabled", revision: 1, url: `${base}/${d.id}`, project: { id: p.id, name: p.name } })),
        );
      },
    },
  ],
};
