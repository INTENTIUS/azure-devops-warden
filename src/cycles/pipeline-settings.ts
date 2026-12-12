/**
 * pipeline-settings: a project's pipeline settings, the booleans of
 * `GET` and `PATCH {project}/_apis/build/generalsettings`.
 *
 * The policy section `pipelineSettings` uses the API's own field names. The
 * reference documents no organization-level form, so the cycle runs once per
 * declared project. It reads the settings once and, when a declared field
 * differs, writes one PATCH holding only the declared fields that differ.
 * It then reads the settings again; a declared field that still differs is a
 * failed change, because a setting the organization enforces is returned as
 * the organization holds it.
 */

import { AzureDevOpsApiError } from "../auth/errors.js";
import type { PipelineSettingsConfig } from "../config/types.js";
import { readGovernanceSchema } from "../config/validate.js";
import {
  declaredFieldChanges,
  defineCycle,
  diffSingleton,
  policyFieldPath,
  projectApi,
  type ChangeSetEntry,
} from "./_shared.js";

/** What the service returns: the policy's fields, with every field present. */
export type LivePipelineSettings = Record<string, unknown>;

const RESOURCE_TYPE = "pipeline-settings";
const PATH = "_apis/build/generalsettings";

const ORG_HINT = "an organization-level setting may hold it";

/** The statuses with which the service turns down a write it will not take. */
const REFUSED = new Set([400, 409, 412]);

export const pipelineSettingsCycle = defineCycle({
  name: "pipeline-settings",
  verb: "policy-guardrail",
  scopeKind: "project",
  ownedTypes: [],

  buildDesired(scope): PipelineSettingsConfig | undefined {
    return scope.config.pipelineSettings;
  },

  /** The settings are one object per project. */
  declaredObjects: () => 1,

  /** One GET. An absent field is not asked for, since the API returns the whole object. */
  fetchLive({ client, scope, budget }): Promise<LivePipelineSettings> {
    return client.get<LivePipelineSettings>("buildGeneralSettings", projectApi(scope, PATH), budget);
  },

  diff(desired, live, { scope }) {
    const entries: ChangeSetEntry[] = [];
    diffSingleton(RESOURCE_TYPE, scope.project, desired, live, entries);
    return { entries, managedCounts: {} };
  },

  /**
   * One PATCH with the changed fields only, checked against the settings the
   * PATCH answers with. A read straight after a write can still return the old
   * values for a moment, so a GET is used only when the answer carries no
   * settings. Throws when the write is refused or when a declared field still
   * differs afterwards; the runner records either as a failed change.
   */
  async apply({ client, scope, budget }, entry) {
    const fields = entry.fields ?? [];
    const body = Object.fromEntries(fields.map((f) => [f.field, f.after]));
    const path = projectApi(scope, PATH);
    let answered: unknown;
    try {
      answered = await client.send("PATCH", "buildGeneralSettings", path, body, budget);
    } catch (err) {
      if (err instanceof AzureDevOpsApiError && err.status !== undefined && REFUSED.has(err.status)) {
        throw new Error(`${err.message}; the service refused the change, and ${ORG_HINT}`);
      }
      throw err;
    }
    const echoed = typeof answered === "object" && answered !== null && fields.every((f) => f.field in (answered as object));
    const after = echoed ? (answered as LivePipelineSettings) : await client.get<LivePipelineSettings>("buildGeneralSettings", path, budget);
    const held = declaredFieldChanges(entry.after as object, after);
    if (held.length > 0) {
      const names = held.map((f) => `${f.field} is ${JSON.stringify(f.before)}, not ${JSON.stringify(f.after)}`).join("; ");
      throw new Error(`pipeline settings of ${scope.project} still differ after the write (${names}); ${ORG_HINT}`);
    }
  },

  fieldPath: (scope, _entry, field) => policyFieldPath(scope, "pipelineSettings", field),

  /** Every setting the policy schema knows, as the project reads it, an organization-enforced value included. */
  async dump({ client, scope, budget }) {
    const live = await client.get<LivePipelineSettings>("buildGeneralSettings", projectApi(scope, PATH), budget);
    const defs = (readGovernanceSchema().$defs ?? {}) as Record<string, { properties?: Record<string, unknown> }>;
    const settings: Record<string, boolean> = {};
    for (const field of Object.keys(defs.PipelineSettingsConfig?.properties ?? {})) {
      if (typeof live[field] === "boolean") settings[field] = live[field];
    }
    return { config: Object.keys(settings).length === 0 ? {} : { pipelineSettings: settings as PipelineSettingsConfig } };
  },
});
