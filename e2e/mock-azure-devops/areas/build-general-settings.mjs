/**
 * A project's pipeline settings, shaped as `PipelineGeneralSettings` in the
 * 7.1 reference:
 *
 *   GET   {project}/_apis/build/generalsettings    the 19 boolean fields
 *   PATCH {project}/_apis/build/generalsettings    any of them; answers with the settings
 *
 * The reference documents no organization-level form, so the mock has none.
 * A field the body does not name is left as it is. A field that is not one of
 * the 19, or is not a boolean, is a 400.
 *
 * A field can be held by an organization-level setting (`enforce` in a seed or
 * a change): a PATCH naming it is answered 200 and the value stays, as the
 * service does for a setting the organization enforces.
 */

import { badRequest, notFound, ok } from "../http.mjs";
import { findProject } from "./projects.mjs";

/** The mock's starting values for a project, in the reference's field order. The reference gives no defaults. */
export const SETTINGS_DEFAULTS = {
  auditEnforceSettableVar: false,
  buildsEnabledForForks: true,
  disableClassicBuildPipelineCreation: false,
  disableClassicPipelineCreation: false,
  disableClassicReleasePipelineCreation: false,
  enableShellTasksArgsSanitizing: true,
  enableShellTasksArgsSanitizingAudit: false,
  enforceJobAuthScope: true,
  enforceJobAuthScopeForForks: true,
  enforceJobAuthScopeForReleases: true,
  enforceNoAccessToSecretsFromForks: true,
  enforceReferencedRepoScopedToken: false,
  enforceSettableVar: true,
  forkProtectionEnabled: false,
  isCommentRequiredForPullRequest: false,
  publishPipelineMetadata: false,
  requireCommentsForNonTeamMemberAndNonContributors: false,
  requireCommentsForNonTeamMembersOnly: false,
  statusBadgesArePrivate: false,
};

const FIELDS = Object.keys(SETTINGS_DEFAULTS);

function settingsOf(org, project) {
  let s = org.pipelineSettings.get(project.id);
  if (!s) {
    s = { values: { ...SETTINGS_DEFAULTS }, enforced: new Set() };
    org.pipelineSettings.set(project.id, s);
  }
  return s;
}

function projectOr404(ctx) {
  const p = findProject(ctx.org, ctx.params.project);
  return p ? { p } : { res: notFound(`TF200016: The following project does not exist: ${ctx.params.project}.`) };
}

/** Apply `values` and `enforce` from a seed or a change, checking names and types. */
function assign(s, values = {}, enforce = []) {
  for (const [k, v] of Object.entries(values)) {
    if (!FIELDS.includes(k) || typeof v !== "boolean") throw new Error(`${k} is not a boolean pipeline setting`);
    s.values[k] = v;
  }
  for (const k of enforce) {
    if (!FIELDS.includes(k)) throw new Error(`${k} is not a pipeline setting`);
    s.enforced.add(k);
  }
}

export default {
  name: "buildGeneralSettings",

  init(org) {
    org.pipelineSettings = new Map();
  },

  /** Seed shape: `projects: { Name: { pipelineSettings: { forkProtectionEnabled: true }, enforcedSettings: ["enforceJobAuthScope"] } }`. */
  seed(org, orgSeed) {
    for (const [pname, p] of Object.entries(orgSeed.projects ?? {})) {
      const project = findProject(org, pname);
      if (!project || (!p.pipelineSettings && !p.enforcedSettings)) continue;
      assign(settingsOf(org, project), p.pipelineSettings, p.enforcedSettings);
    }
  },

  /**
   * Out-of-band change:
   *   `{ area: "buildGeneralSettings", org, project, set: { forkProtectionEnabled: true } }`
   *   `{ area: "buildGeneralSettings", org, project, enforce: ["enforceJobAuthScope"] }`   hold fields at their value
   */
  change(org, body) {
    const project = findProject(org, body.project);
    if (!project) return { status: 404, body: { message: `no project ${body.project}` } };
    const s = settingsOf(org, project);
    try {
      assign(s, body.set, body.enforce);
    } catch (err) {
      return { status: 400, body: { message: err.message } };
    }
    return { status: 200, body: { ...s.values } };
  },

  routes: [
    {
      method: "GET",
      path: "{project}/_apis/build/generalsettings",
      area: "buildGeneralSettings",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        return res ?? ok({ ...settingsOf(ctx.org, p).values });
      },
    },
    {
      method: "PATCH",
      path: "{project}/_apis/build/generalsettings",
      area: "buildGeneralSettings",
      handle(ctx) {
        const { p, res } = projectOr404(ctx);
        if (res) return res;
        const b = ctx.body;
        if (b === null || typeof b !== "object" || Array.isArray(b)) return badRequest("The request body must be a JSON object of pipeline settings.");
        for (const [k, v] of Object.entries(b)) {
          if (!FIELDS.includes(k)) return badRequest(`${k} is not a pipeline general setting.`);
          if (typeof v !== "boolean") return badRequest(`${k} must be true or false.`);
        }
        const s = settingsOf(ctx.org, p);
        for (const [k, v] of Object.entries(b)) if (!s.enforced.has(k)) s.values[k] = v;
        return ok({ ...s.values });
      },
    },
  ],
};
