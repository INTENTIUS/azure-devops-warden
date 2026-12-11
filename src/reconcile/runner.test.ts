import { describe, it, expect } from "vitest";
import { runReconcile } from "./runner.js";
import { defineCycle, type AnyCycle } from "./cycle.js";
import { formatPlanLine } from "./plan.js";
import type { PolicyProvenance } from "./origin.js";
import { fakeClient, fakeGroupsCycle, fakePoolsCycle, fakeSettingsCycle } from "../cycles/_testutil.js";
import type { GovernanceConfig, OrgConfig } from "../config/types.js";

const SETTINGS = "GET Platform/_apis/build/generalsettings";
const GROUPS = "GET Platform/_apis/distributedtask/variablegroups";

const groups = (...names: string[]) => names.map((name, i) => ({ id: i + 1, name, description: `${name} group` }));

describe("selective by omission", () => {
  it("a field absent from the policy is never diffed or written, though its live value differs from the default", async () => {
    // enforceJobAuthScope defaults to true on the service; the live value is false and the policy leaves it out.
    const client = fakeClient({ [SETTINGS]: { enforceJobAuthScope: false, disableClassicPipelineCreation: true } });
    const config: GovernanceConfig = { orgs: { acme: { projects: { Platform: { pipelineSettings: { disableClassicPipelineCreation: true } } } } } };
    for (const mode of ["dry-run", "apply"] as const) {
      const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle], mode });
      expect(r.cycles).toHaveLength(1);
      expect(r.cycles[0].lines).toEqual([]);
      expect(r.changeSets[0].entries).toEqual([]);
    }
    expect(client.writes()).toEqual([]);
  });

  it("an empty section reads the live state and plans nothing", async () => {
    const client = fakeClient({ [SETTINGS]: { enforceJobAuthScope: false } });
    const r = await runReconcile({ config: { orgs: { acme: { projects: { Platform: { pipelineSettings: {} } } } } }, client, cycles: [fakeSettingsCycle] });
    expect(r.cycles[0].counts).toEqual({ create: 0, update: 0, delete: 0 });
  });
});

describe("a cycle whose section is absent from every scope", () => {
  it("sends no request and is reported as not declared", async () => {
    const client = fakeClient({ [SETTINGS]: {}, [GROUPS]: [] });
    const config: GovernanceConfig = { orgs: { acme: { owned: ["variable-group"], projects: { Platform: { repos: { api: {} } }, Payments: {} } } } };
    const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle, fakeGroupsCycle, fakePoolsCycle], mode: "apply" });
    expect(client.calls).toEqual([]);
    expect(r.cycles).toEqual([]);
    expect(r.notDeclared).toEqual(["fake-settings", "fake-groups", "fake-pools"]);
    expect(r.completed).toBe(true);
  });

  it("runs only in the scopes that declare it", async () => {
    const client = fakeClient({ [SETTINGS]: {}, "GET Payments/_apis/build/generalsettings": {} });
    const config: GovernanceConfig = { orgs: { acme: { projects: { Platform: { pipelineSettings: {} }, Payments: {} } } } };
    const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle] });
    expect(r.cycles.map((c) => c.org)).toEqual(["project:acme/Platform"]);
    expect(client.calls.map((c) => c.path)).toEqual(["Platform/_apis/build/generalsettings"]);
  });
});

describe("deletes", () => {
  const config = (owned?: OrgConfig["owned"]): GovernanceConfig => ({
    orgs: { acme: { owned, projects: { Platform: { variableGroups: { build: { description: "build group" } } } } } },
  });

  it("a live object the policy does not declare is in no change when owned does not list its type", async () => {
    for (const owned of [undefined, [], ["repo" as const]]) {
      const client = fakeClient({ [GROUPS]: groups("build", "stale") });
      const r = await runReconcile({ config: config(owned), client, cycles: [fakeGroupsCycle], mode: "apply" });
      expect(r.changeSets[0].entries).toEqual([]);
      expect(client.writes()).toEqual([]);
    }
  });

  it("is planned and applied when owned lists the type", async () => {
    const client = fakeClient({ [GROUPS]: groups("build", "stale", "a", "b", "c") });
    const r = await runReconcile({ config: config(["variable-group"]), client, cycles: [fakeGroupsCycle], mode: "apply" });
    expect(r.changeSets[0].entries.map((e) => [e.kind, e.key])).toEqual([["delete", "stale"], ["delete", "a"], ["delete", "b"], ["delete", "c"]]);
    // 4 of 5 live groups: over the cap, so blocked.
    expect(r.cycles[0].guardrailBlocked).toBe(true);
    expect(client.writes()).toEqual([]);
  });

  it("a delete of a type outside the cycle's ownedTypes is dropped even when owned lists it", async () => {
    const rogue: AnyCycle = { ...fakeGroupsCycle, name: "rogue", ownedTypes: [] };
    const client = fakeClient({ [GROUPS]: groups("build", "stale") });
    const r = await runReconcile({ config: config(["variable-group"]), client, cycles: [rogue], mode: "apply" });
    expect(r.changeSets[0].entries).toEqual([]);
    expect(client.writes()).toEqual([]);
  });
});

describe("the removal cap", () => {
  const config: GovernanceConfig = { orgs: { acme: { owned: ["variable-group"], projects: { Platform: { variableGroups: { build: {} } } } } } };

  it("blocks an apply whose deletes exceed the fraction of that type's live count", async () => {
    const client = fakeClient({ [GROUPS]: groups("build", "x", "y") });
    const r = await runReconcile({ config, client, cycles: [fakeGroupsCycle], mode: "apply" });
    expect(r.changeSets[0].managedCounts).toEqual({ "variable-group": 3 });
    const cr = r.cycles[0];
    expect(cr.guardrailBlocked).toBe(true);
    expect(cr.guardrails.ok).toBe(false);
    expect(cr.applied).toEqual([]);
    expect(client.writes()).toEqual([]);
  });

  it("applies the same plan with allowGuardrailOverride", async () => {
    const client = fakeClient({ [GROUPS]: groups("build", "x", "y") });
    const r = await runReconcile({ config, client, cycles: [fakeGroupsCycle], mode: "apply", allowGuardrailOverride: true });
    expect(r.cycles[0].guardrailBlocked).toBe(false);
    expect(r.cycles[0].applied).toHaveLength(2);
    expect(client.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE Platform/_apis/distributedtask/variablegroups/2",
      "DELETE Platform/_apis/distributedtask/variablegroups/3",
    ]);
  });

  it("passes when the fraction allows it", async () => {
    const client = fakeClient({ [GROUPS]: groups("build", "x", "y") });
    const r = await runReconcile({ config, client, cycles: [fakeGroupsCycle], mode: "apply", removalCapFraction: 0.75 });
    expect(r.cycles[0].guardrails.ok).toBe(true);
    expect(r.cycles[0].applied).toHaveLength(2);
  });

  it("does not count a rename as a delete", async () => {
    const renamed: GovernanceConfig = { orgs: { acme: { owned: ["variable-group"], projects: { Platform: { variableGroups: { release: { previously: "build" } } } } } } };
    const client = fakeClient({ [GROUPS]: groups("build") });
    const r = await runReconcile({ config: renamed, client, cycles: [fakeGroupsCycle], mode: "apply" });
    expect(r.changeSets[0].entries.map((e) => [e.kind, e.key, e.fields?.[0]])).toEqual([["update", "release", { field: "name", before: "build", after: "release" }]]);
    expect(r.cycles[0].guardrails.ok).toBe(true);
  });
});

describe("a dry run", () => {
  it("sends only GET, even with drift, creates and owned deletes in the plan", async () => {
    const client = fakeClient({ [SETTINGS]: { enforceJobAuthScope: false }, [GROUPS]: groups("build", "stale") });
    const config: GovernanceConfig = {
      orgs: { acme: { owned: ["variable-group"], projects: { Platform: { pipelineSettings: { enforceJobAuthScope: true }, variableGroups: { build: { description: "new" }, fresh: {} } } } } },
    };
    const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle, fakeGroupsCycle] });
    expect(r.cycles.map((c) => c.counts)).toEqual([
      { create: 0, update: 1, delete: 0 },
      { create: 1, update: 1, delete: 1 },
    ]);
    expect(client.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("refuses a write from fetchLive, and lets through a POST the cycle lists as a read", async () => {
    const writer = defineCycle({
      ...fakeSettingsCycle,
      name: "writer",
      fetchLive: async ({ client, scope, budget }) => {
        await client.send("POST", "policyConfigurations", `${scope.project}/_apis/policy/evaluations`, {}, budget);
        return client.send<Record<string, unknown>>("PATCH", "buildGeneralSettings", `${scope.project}/_apis/build/generalsettings`, {}, budget);
      },
    });
    const config: GovernanceConfig = { orgs: { acme: { projects: { Platform: { pipelineSettings: {} } } } } };
    const blocked = fakeClient();
    const r1 = await runReconcile({ config, client: blocked, cycles: [writer] });
    expect(r1.errored[0].error).toMatch(/cycle writer tried to send POST Platform\/_apis\/policy\/evaluations while reading live state/);
    expect(blocked.calls).toEqual([]);

    const reader = { ...writer, readsByPost: [{ area: "policyConfigurations" as const, path: /^[^/]+\/_apis\/policy\/evaluations$/ }] };
    const allowed = fakeClient();
    const r2 = await runReconcile({ config, client: allowed, cycles: [reader], mode: "apply" });
    expect(allowed.calls.map((c) => c.method)).toEqual(["POST"]);
    expect(r2.errored[0].error).toMatch(/tried to send PATCH/);
  });
});

describe("plan lines", () => {
  const config: GovernanceConfig = {
    orgs: { acme: { owned: ["variable-group"], projects: { Platform: { pipelineSettings: { enforceJobAuthScope: true }, variableGroups: { build: { description: "new" }, fresh: { description: "f" } } } } } },
  };
  const client = () => fakeClient({ [SETTINGS]: { enforceJobAuthScope: false }, [GROUPS]: groups("build", "stale") });

  it("name the scope, the cycle, the object and the field", async () => {
    const r = await runReconcile({ config, client: client(), cycles: [fakeSettingsCycle, fakeGroupsCycle] });
    expect(r.cycles.flatMap((c) => c.lines.map(formatPlanLine))).toEqual([
      "project:acme/Platform fake-settings: update fake-settings Platform enforceJobAuthScope: false -> true",
      'project:acme/Platform fake-groups: update variable-group build description: "build group" -> "new"',
      'project:acme/Platform fake-groups: create variable-group fresh description: "f"',
      "project:acme/Platform fake-groups: delete variable-group stale",
    ]);
  });

  it("name the origin of each value when the policy was folded", async () => {
    const provenance: PolicyProvenance = {
      paths: {
        "orgs.acme.projects.Platform.pipelineSettings.enforceJobAuthScope": { kind: "direct" },
        "orgs.acme.projects.Platform.variableGroups.build.description": {
          kind: "composite-parameter",
          composite: "group",
          parameters: ["description"],
          arguments: { description: { file: "governance.ts", line: 9, column: 20 } },
        },
      },
    };
    const r = await runReconcile({ config, client: client(), cycles: [fakeSettingsCycle, fakeGroupsCycle], provenance });
    const text = r.cycles.flatMap((c) => c.lines.map(formatPlanLine));
    expect(text).toContain("project:acme/Platform fake-settings: update fake-settings Platform enforceJobAuthScope: false -> true <- direct");
    expect(text).toContain(
      'project:acme/Platform fake-groups: update variable-group build description: "build group" -> "new" <- group(...) argument description at governance.ts:9:20',
    );
    expect(text).toContain('project:acme/Platform fake-groups: create variable-group fresh description: "f" <- unknown (not reported)');
    expect(r.cycles[1].lines.find((l) => l.key === "build")?.path).toBe("orgs.acme.projects.Platform.variableGroups.build.description");
  });
});

describe("the loop", () => {
  it("runs once per scope id per cycle, each cycle only on its scope kind, and stamps the cycle's verb", async () => {
    const client = fakeClient({
      [SETTINGS]: { a: 1 },
      "GET Payments/_apis/build/generalsettings": { a: 1 },
      "GET _apis/distributedtask/pools": [],
    });
    const config: GovernanceConfig = {
      orgs: { acme: { agentPools: {}, projects: { Platform: { pipelineSettings: { a: 2 } as never }, Payments: { pipelineSettings: { a: 3 } as never } } } },
    };
    const r = await runReconcile({ config, client, cycles: [fakePoolsCycle, fakeSettingsCycle] });
    expect(r.cycles.map((c) => `${c.name}@${c.org}`)).toEqual(["fake-pools@org:acme", "fake-settings@project:acme/Platform", "fake-settings@project:acme/Payments"]);
    expect(client.calls).toHaveLength(3);
    expect(r.changeSets.flatMap((cs) => cs.entries.map((e) => e.verb))).toEqual(["policy-guardrail", "policy-guardrail"]);
  });

  it("carries on after a scope fails, and records the failure", async () => {
    const client = fakeClient({ [SETTINGS]: new Error("boom"), "GET Payments/_apis/build/generalsettings": { a: 1 } });
    const config: GovernanceConfig = { orgs: { acme: { projects: { Platform: { pipelineSettings: { a: 2 } as never }, Payments: { pipelineSettings: { a: 2 } as never } } } } };
    const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle], mode: "apply" });
    expect(r.errored).toEqual([{ name: "fake-settings", org: "project:acme/Platform", stage: "fetchLive", error: "boom" }]);
    expect(r.cycles.map((c) => c.org)).toEqual(["project:acme/Payments"]);
    expect(r.cycles[0].applied).toHaveLength(1);
    expect(r.completed).toBe(false);
  });

  it("shares one request budget across cycles and defers what it does not reach", async () => {
    const client = fakeClient({ [SETTINGS]: {}, [GROUPS]: [] });
    const config: GovernanceConfig = { orgs: { acme: { projects: { Platform: { pipelineSettings: {}, variableGroups: {} } } } } };
    const r = await runReconcile({ config, client, cycles: [fakeSettingsCycle, fakeGroupsCycle], requestBudget: 1 });
    expect(client.calls).toHaveLength(1);
    expect(r.deferred.skippedCycles).toEqual(["fake-groups@project:acme/Platform"]);
    expect(r.budgetRemaining).toBe(0);
    expect(r.completed).toBe(false);
  });

  it("records a cycle whose buildDesired throws, and runs the rest", async () => {
    const broken = defineCycle({ ...fakePoolsCycle, name: "broken", buildDesired: () => { throw new Error("bad section"); } });
    const client = fakeClient({ "GET _apis/distributedtask/pools": [] });
    const r = await runReconcile({ config: { orgs: { acme: { agentPools: {} } } }, client, cycles: [broken, fakePoolsCycle] });
    expect(r.errored).toEqual([{ name: "broken", org: "org:acme", stage: "buildDesired", error: "bad section" }]);
    expect(r.cycles.map((c) => c.name)).toEqual(["fake-pools"]);
    expect(r.notDeclared).toEqual([]);
  });
});
