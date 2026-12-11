import { describe, it, expect } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { PipelineSettingsConfig } from "../config/types.js";
import { pipelineSettingsCycle as cycle, type LivePipelineSettings } from "./pipeline-settings.js";
import { diffContext, fakeClient, type FakeCall, makeBudget, projectScope } from "./_testutil.js";

const PATH = "Platform/_apis/build/generalsettings";

const LIVE: LivePipelineSettings = {
  auditEnforceSettableVar: false,
  buildsEnabledForForks: true,
  disableClassicBuildPipelineCreation: false,
  disableClassicPipelineCreation: false,
  disableClassicReleasePipelineCreation: false,
  enableShellTasksArgsSanitizing: true,
  enableShellTasksArgsSanitizingAudit: false,
  enforceJobAuthScope: false,
  enforceJobAuthScopeForForks: true,
  enforceJobAuthScopeForReleases: false,
  enforceNoAccessToSecretsFromForks: true,
  enforceReferencedRepoScopedToken: false,
  enforceSettableVar: false,
  forkProtectionEnabled: false,
  isCommentRequiredForPullRequest: false,
  publishPipelineMetadata: true,
  requireCommentsForNonTeamMemberAndNonContributors: false,
  requireCommentsForNonTeamMembersOnly: false,
  statusBadgesArePrivate: false,
};

const scopeOf = (pipelineSettings?: PipelineSettingsConfig) => projectScope("Platform", pipelineSettings === undefined ? {} : { pipelineSettings });

/** Run the four steps against a fake service that holds `state` and applies a PATCH to it. */
async function run(desired: PipelineSettingsConfig, state: LivePipelineSettings = { ...LIVE }, patch?: (body: Record<string, unknown>, state: LivePipelineSettings) => void) {
  const client = fakeClient({
    [`GET ${PATH}`]: () => ({ ...state }),
    [`PATCH ${PATH}`]: (call: FakeCall) => {
      const body = call.body as Record<string, unknown>;
      if (patch) patch(body, state);
      else Object.assign(state, body);
      return { ...state };
    },
  });
  const scope = scopeOf(desired);
  const budget = makeBudget();
  const live = await cycle.fetchLive({ client, scope, budget }, desired);
  const { entries } = cycle.diff(desired, live, diffContext(scope));
  return { client, scope, budget, live, entries, state };
}

describe("pipeline-settings cycle", () => {
  it("runs in a project and is declared by pipelineSettings, and by nothing else", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.verb).toBe("policy-guardrail");
    expect(cycle.ownedTypes).toEqual([]);
    expect(cycle.buildDesired(scopeOf())).toBeUndefined();
    expect(cycle.buildDesired(scopeOf({ forkProtectionEnabled: true }))).toEqual({ forkProtectionEnabled: true });
    expect(cycle.buildDesired(scopeOf({}))).toEqual({});
  });

  it("reads once, with one GET, and plans nothing when the declared fields match", async () => {
    const r = await run({ buildsEnabledForForks: true, publishPipelineMetadata: true });
    expect(r.client.calls).toHaveLength(1);
    expect(r.client.calls[0]).toMatchObject({ method: "GET", area: "buildGeneralSettings", path: PATH });
    expect(r.budget.used).toBe(1);
    expect(r.entries).toEqual([]);
  });

  it("plans a one-field change and sends only that field", async () => {
    const r = await run({ forkProtectionEnabled: true, buildsEnabledForForks: true });
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ kind: "update", resourceType: "pipeline-settings", key: "Platform" });
    expect(r.entries[0].fields).toEqual([{ field: "forkProtectionEnabled", before: false, after: true }]);
    await cycle.apply({ client: r.client, scope: r.scope, budget: r.budget }, r.entries[0]);
    expect(r.client.writes()).toHaveLength(1);
    expect(r.client.writes()[0]).toMatchObject({ method: "PATCH", area: "buildGeneralSettings", path: PATH, body: { forkProtectionEnabled: true } });
    expect(r.state.forkProtectionEnabled).toBe(true);
  });

  it("plans a many-field change, in one PATCH, and leaves the undeclared and matching fields out of the body", async () => {
    const r = await run({ enforceJobAuthScope: true, enforceJobAuthScopeForReleases: true, statusBadgesArePrivate: true, publishPipelineMetadata: true, buildsEnabledForForks: false });
    expect(r.entries).toHaveLength(1);
    await cycle.apply({ client: r.client, scope: r.scope, budget: r.budget }, r.entries[0]);
    const writes = r.client.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0].body).toEqual({ enforceJobAuthScope: true, enforceJobAuthScopeForReleases: true, statusBadgesArePrivate: true, buildsEnabledForForks: false });
    expect(writes[0].body).not.toHaveProperty("publishPipelineMetadata");
    // The PATCH answers with the settings, so the result is checked against that answer and not read again.
    expect(r.client.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("never compares or sends a field the policy leaves out, whatever its live value", async () => {
    const r = await run({ forkProtectionEnabled: true });
    expect(r.entries[0].fields?.map((f) => f.field)).toEqual(["forkProtectionEnabled"]);
    await cycle.apply({ client: r.client, scope: r.scope, budget: r.budget }, r.entries[0]);
    expect(Object.keys(r.client.writes()[0].body as object)).toEqual(["forkProtectionEnabled"]);
    // A field set to undefined counts as absent, too.
    const u = await run({ forkProtectionEnabled: undefined, enforceSettableVar: true });
    expect(u.entries[0].fields?.map((f) => f.field)).toEqual(["enforceSettableVar"]);
  });

  it("an empty section plans nothing and sends no write", async () => {
    const r = await run({});
    expect(r.entries).toEqual([]);
    expect(r.client.writes()).toEqual([]);
  });

  it("reports a setting the organization enforces as the service returns it", async () => {
    const r = await run({ enforceJobAuthScope: true }, { ...LIVE, enforceJobAuthScope: false });
    expect(r.entries[0].fields).toEqual([{ field: "enforceJobAuthScope", before: false, after: true }]);
  });

  it("fails the change when the service ignores the write, naming a possible organization-level setting", async () => {
    const r = await run({ enforceJobAuthScope: true }, { ...LIVE }, () => {});
    await expect(cycle.apply({ client: r.client, scope: r.scope, budget: r.budget }, r.entries[0])).rejects.toThrow(
      /still differ after the write \(enforceJobAuthScope is false, not true\); an organization-level setting may hold it/,
    );
    expect(r.client.writes()).toHaveLength(1);
  });

  it("fails the change when the service refuses the write, naming a possible organization-level setting", async () => {
    const client = fakeClient({
      [`GET ${PATH}`]: { ...LIVE },
      [`PATCH ${PATH}`]: new AzureDevOpsApiError("PATCH Platform/_apis/build/generalsettings returned 400: not allowed", 400, "PATCH", PATH),
    });
    const scope = scopeOf({ enforceJobAuthScope: true });
    const budget = makeBudget();
    const desired = { enforceJobAuthScope: true };
    const live = await cycle.fetchLive({ client, scope, budget }, desired);
    const [entry] = cycle.diff(desired, live, diffContext(scope)).entries;
    await expect(cycle.apply({ client, scope, budget }, entry)).rejects.toThrow(/returned 400.*an organization-level setting may hold it/);
  });

  it("passes any other error from the write on unchanged", async () => {
    const boom = new AzureDevOpsApiError("PATCH returned 500", 500, "PATCH", PATH);
    const client = fakeClient({ [`GET ${PATH}`]: { ...LIVE }, [`PATCH ${PATH}`]: boom });
    const scope = scopeOf({ enforceJobAuthScope: true });
    const budget = makeBudget();
    const [entry] = cycle.diff({ enforceJobAuthScope: true }, LIVE, diffContext(scope)).entries;
    await expect(cycle.apply({ client, scope, budget }, entry)).rejects.toBe(boom);
  });

  it("names the policy path of a field", async () => {
    const r = await run({ forkProtectionEnabled: true });
    expect(cycle.fieldPath(r.scope, r.entries[0], "forkProtectionEnabled")).toBe("orgs.acme.projects.Platform.pipelineSettings.forkProtectionEnabled");
  });
});
