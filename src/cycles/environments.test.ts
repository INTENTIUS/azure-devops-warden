import { describe, expect, it } from "vitest";
import { GovernanceConfigError } from "../config/errors.js";
import type { ProjectConfig } from "../config/types.js";
import { policyIssues } from "../config/validate.js";
import { entryLines, formatPlanLine } from "../reconcile/plan.js";
import { APPROVAL_TYPE, BUSINESS_HOURS_DEFINITION, TASK_CHECK_TYPE, environmentsCycle as cycle } from "./environments.js";
import { environmentId } from "./_environments.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer, type FakeCall } from "./_testutil.js";

const ENVS = "Platform/_apis/distributedtask/environments";
const CHECKS = "Platform/_apis/pipelines/checks/configurations";
const IDS = "_apis/identities";
const JANE = "11111111-1111-4111-8111-111111111111";
const GROUP = "22222222-2222-4222-8222-222222222222";

const ident = (id: string, name: string, group = false) => ({
  id,
  providerDisplayName: group ? `[acme]\\${name}` : name,
  ...(group ? { isContainer: true } : {}),
  properties: { Account: { $value: name } },
});

const approval = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  type: APPROVAL_TYPE,
  timeout: 43200,
  settings: { approvers: [{ displayName: null, id: JANE }], executionOrder: "anyOrder", minRequiredApprovers: 1, instructions: "Check the change", blockedApprovers: [] },
  ...over,
});

const hours = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  type: TASK_CHECK_TYPE,
  timeout: 43200,
  settings: {
    displayName: "Business Hours",
    definitionRef: BUSINESS_HOURS_DEFINITION,
    inputs: { businessDays: "Monday,Tuesday", timeZone: "UTC", startTime: "04:00", endTime: "11:00" },
    retryInterval: 5,
  },
  ...over,
});

const branchControl = { id: 9, type: { id: "fe1de3ee-a436-41b4-bb20-f6eb4cb879a7", name: "Task Check" }, timeout: 1, settings: { displayName: "Branch control", definitionRef: { id: "x", name: "evaluateBranchProtection", version: "0.0.1" }, inputs: { allowedBranches: "refs/heads/main" } } };
const otherType = { id: 10, type: { id: "aaaaaaaa-0000-4000-8000-000000000000", name: "Something else" }, timeout: 1, settings: {} };

const identityRoutes = (): Record<string, FakeAnswer> => ({
  [`GET ${IDS}`]: (call: FakeCall) => {
    const q = call.query ?? {};
    if (q.identityIds) return { value: String(q.identityIds).split(",").map((i) => ident(i, "Someone Else")) };
    const name = String(q.filterValue);
    if (name.toLowerCase() === "jane doe") return { value: [ident(JANE, "Jane Doe")] };
    if (name.toLowerCase() === "release approvers") return { value: [ident(GROUP, "Release Approvers", true)] };
    return { value: [] };
  },
});

const base = (checks: unknown[] = [], extra: Record<string, FakeAnswer> = {}): Record<string, FakeAnswer> => ({
  [`GET ${ENVS}`]: [{ id: 7, name: "prod", description: "Production" }, { id: 8, name: "old" }],
  [`GET ${CHECKS}`]: checks,
  ...identityRoutes(),
  ...extra,
});

const scopeOf = (config: ProjectConfig) => projectScope("Platform", config);

async function plan(config: ProjectConfig, routes: Record<string, FakeAnswer> = base(), owned: string[] = []) {
  const scope = scopeOf(config);
  const client = fakeClient(routes);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, desired, live, ...cycle.diff(desired, live, diffContext(scope, owned)) };
}

async function applyAll(config: ProjectConfig, routes: Record<string, FakeAnswer>, owned: string[] = []) {
  const p = await plan(config, routes, owned);
  const writer = fakeClient(routes);
  for (const e of p.entries) await cycle.apply({ client: writer, scope: p.scope, budget: makeBudget() }, e);
  return { ...p, writer };
}

describe("environments cycle", () => {
  it("is declared by environments, takes the policy-guardrail verb and owns two types", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.verb).toBe("policy-guardrail");
    expect([...cycle.ownedTypes]).toEqual(["environment", "environment-check"]);
    expect(cycle.buildDesired(scopeOf({}))).toBeUndefined();
  });

  describe("environments", () => {
    it("creates a declared environment that is missing, with its description", async () => {
      const { entries, writer } = await applyAll({ environments: { staging: { description: "Pre-production" } } }, base());
      expect(entries.map((e) => [e.kind, e.resourceType, e.key])).toEqual([["create", "environment", "staging"]]);
      expect(writer.writes()).toEqual([expect.objectContaining({ method: "POST", area: "environments", path: ENVS, body: { name: "staging", description: "Pre-production" } })]);
    });

    it("diffs the description and sends it with the name on update", async () => {
      const { entries, writer } = await applyAll({ environments: { prod: { description: "Live" } } }, base());
      expect(entries[0].fields).toEqual([{ field: "description", before: "Production", after: "Live" }]);
      expect(writer.writes()).toEqual([expect.objectContaining({ method: "PATCH", path: `${ENVS}/7`, body: { name: "prod", description: "Live" } })]);
    });

    it("does not compare a description the policy leaves out, and matches names without regard to case", async () => {
      expect((await plan({ environments: { PROD: {} } })).entries).toEqual([]);
    });

    it("deletes an undeclared environment only when owned lists environment", async () => {
      const config = { environments: { prod: {} } };
      expect((await plan(config)).entries).toEqual([]);
      const { entries, writer } = await applyAll(config, base(), ["environment"]);
      expect(entries.map((e) => [e.kind, e.key])).toEqual([["delete", "old"]]);
      expect(writer.writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `${ENVS}/8` })]);
    });

    it("reads no checks when the policy declares none", async () => {
      const { client } = await plan({ environments: { prod: { description: "Production" } } });
      expect(client.calls.some((c) => c.path === CHECKS)).toBe(false);
    });
  });

  describe("approval check", () => {
    const declared = { approvers: ["Jane Doe"], minRequiredApprovers: 1, instructions: "Check the change", executionOrder: "anyOrder", timeout: 43200 };

    it("lists checks of the environment with $expand=settings", async () => {
      const { client } = await plan({ environments: { prod: { checks: { approval: declared } } } }, base([approval(21)]));
      const read = client.calls.find((c) => c.path === CHECKS)!;
      expect(read.area).toBe("checkConfigurations");
      expect(read.query).toEqual({ resourceType: "environment", resourceId: "7", $expand: "settings" });
    });

    it("prints only the declared fields on a create line, never the cycle's own bookkeeping", async () => {
      const tasks = [{ displayName: "Branch control", definitionRef: { id: "d1", name: "evaluateBranchProtection", version: "0.0.1" }, timeout: 5 }];
      const { entries } = await plan({ environments: { prod: { checks: { approval: declared, tasks } } } }, base());
      const lines = entries.flatMap((e) => entryLines("project:acme/Platform", "environments", e, () => undefined, undefined));
      expect(new Set(lines.map((l) => l.field))).toEqual(new Set(["approvers", "minRequiredApprovers", "instructions", "executionOrder", "timeout", "displayName", "definitionRef"]));
    });

    it("plans nothing when the live check matches, naming approvers and not ids", async () => {
      const { entries } = await plan({ environments: { prod: { checks: { approval: declared } } } }, base([approval(21)]));
      expect(entries).toEqual([]);
    });

    it("creates the check with resolved approver ids, the environment as its resource and the timeout as given", async () => {
      const { entries, writer } = await applyAll({ environments: { prod: { checks: { approval: declared } } } }, base());
      expect(entries.map((e) => [e.kind, e.resourceType, e.key])).toEqual([["create", "environment-check", "prod/approval"]]);
      expect(writer.writes()).toEqual([
        expect.objectContaining({
          method: "POST",
          area: "checkConfigurations",
          path: CHECKS,
          body: {
            type: APPROVAL_TYPE,
            resource: { type: "environment", id: "7", name: "prod" },
            timeout: 43200,
            settings: { approvers: [{ displayName: null, id: JANE }], minRequiredApprovers: 1, instructions: "Check the change", executionOrder: "anyOrder" },
          },
        }),
      ]);
    });

    it("resolves a group by its name and resolves each name once for the read and the write", async () => {
      const { writer, client } = await applyAll({ environments: { prod: { checks: { approval: { approvers: ["Release Approvers"] } } } } }, base());
      expect((writer.writes()[0].body as { settings: { approvers: unknown[] } }).settings.approvers).toEqual([{ displayName: null, id: GROUP }]);
      expect(client.calls.filter((c) => c.path === IDS)).toHaveLength(1);
    });

    it("names an unknown approver in the error, which is a policy error (exit 2) as an unknown reviewer is", async () => {
      const err = await plan({ environments: { prod: { checks: { approval: { approvers: ["Nobody Here"] } } } } }).catch((e: unknown) => e);
      expect(String(err)).toMatch(/approver 'Nobody Here' matches no user or group/);
      expect(err).toBeInstanceOf(GovernanceConfigError);
      expect((err as GovernanceConfigError).exitCode).toBe(2);
    });

    it("updates only the declared fields that differ and keeps the settings it does not manage", async () => {
      const { entries, writer } = await applyAll({ environments: { prod: { checks: { approval: { minRequiredApprovers: 2, timeout: 60 } } } } }, base([approval(21)]));
      expect(entries[0].fields).toEqual([
        { field: "minRequiredApprovers", before: 1, after: 2 },
        { field: "timeout", before: 43200, after: 60 },
      ]);
      const w = writer.writes();
      expect(w).toHaveLength(1);
      expect(w[0]).toMatchObject({ method: "PATCH", path: `${CHECKS}/21` });
      expect(w[0].body).toEqual({
        type: APPROVAL_TYPE,
        resource: { type: "environment", id: "7", name: "prod" },
        timeout: 60,
        settings: { approvers: [{ displayName: null, id: JANE }], executionOrder: "anyOrder", minRequiredApprovers: 2, instructions: "Check the change", blockedApprovers: [] },
      });
    });

    it("diffs approvers as a set of names, showing the name of an approver the policy does not list", async () => {
      const live = approval(21, { settings: { approvers: [{ id: JANE }, { id: "33333333-3333-4333-8333-333333333333" }], minRequiredApprovers: 1 } });
      const { entries } = await plan({ environments: { prod: { checks: { approval: { approvers: ["Jane Doe"] } } } } }, base([live]));
      expect(entries[0].fields).toEqual([{ field: "approvers", before: ["Jane Doe", "Someone Else"], after: ["Jane Doe"] }]);
      const text = entries.flatMap((e) => entryLines("project:acme/Platform", "environments", e, () => undefined, undefined)).map(formatPlanLine).join("\n");
      expect(text).not.toContain(JANE);
    });

    it("deletes an approval the policy no longer declares only when owned lists environment-check", async () => {
      const config = { environments: { prod: { checks: { businessHours: { timeZone: "UTC" } } } } };
      const routes = base([approval(21), hours(22)]);
      expect((await plan(config, routes)).entries.filter((e) => e.kind === "delete")).toEqual([]);
      const { entries, writer } = await applyAll(config, routes, ["environment-check"]);
      expect(entries.filter((e) => e.kind === "delete").map((e) => e.key)).toEqual(["prod/approval"]);
      expect(writer.writes()).toEqual([expect.objectContaining({ method: "DELETE", path: `${CHECKS}/21` })]);
    });

    it("leaves the checks alone when the environment declares no checks", async () => {
      const { entries } = await plan({ environments: { prod: { description: "Production" } } }, base([approval(21)]), ["environment-check"]);
      expect(entries).toEqual([]);
    });

    it("sends no approvers when the policy declares none, so a create sends only the declared fields", async () => {
      const { writer } = await applyAll({ environments: { prod: { checks: { approval: { instructions: "Look" } } } } }, base());
      expect((writer.writes()[0].body as { settings: unknown }).settings).toEqual({ instructions: "Look" });
      expect(writer.writes()[0].body).not.toHaveProperty("timeout");
    });
  });

  describe("business hours check", () => {
    const declared = { businessDays: ["Monday", "Tuesday"], timeZone: "UTC", startTime: "04:00", endTime: "11:00" };

    it("plans nothing when all four inputs match", async () => {
      expect((await plan({ environments: { prod: { checks: { businessHours: declared } } } }, base([hours(22)]))).entries).toEqual([]);
    });

    it("reconciles each of the four inputs", async () => {
      for (const [field, value, before] of [
        ["businessDays", ["Monday"], ["Monday", "Tuesday"]],
        ["timeZone", "Pacific Standard Time", "UTC"],
        ["startTime", "05:00", "04:00"],
        ["endTime", "12:00", "11:00"],
      ] as const) {
        const { entries, writer } = await applyAll({ environments: { prod: { checks: { businessHours: { [field]: value } } } } }, base([hours(22)]));
        expect(entries[0].fields).toEqual([{ field, before, after: value }]);
        const inputs = ((writer.writes()[0].body as { settings: { inputs: Record<string, string> } }).settings.inputs);
        expect(inputs[field]).toBe(Array.isArray(value) ? value.join(",") : value);
        // the other three inputs are carried from the live check
        expect(Object.keys(inputs).sort()).toEqual(["businessDays", "endTime", "startTime", "timeZone"]);
      }
    });

    it("creates the check as a Task Check that runs evaluateBusinessHours", async () => {
      const { writer } = await applyAll({ environments: { prod: { checks: { businessHours: { ...declared, timeout: 30 } } } } }, base());
      expect(writer.writes()[0].body).toEqual({
        type: TASK_CHECK_TYPE,
        resource: { type: "environment", id: "7", name: "prod" },
        timeout: 30,
        settings: {
          displayName: "Business Hours",
          definitionRef: BUSINESS_HOURS_DEFINITION,
          inputs: { businessDays: "Monday,Tuesday", timeZone: "UTC", startTime: "04:00", endTime: "11:00" },
        },
      });
    });
  });

  describe("task checks", () => {
    const task = { displayName: "Branch control", definitionRef: { id: "x", name: "evaluateBranchProtection", version: "0.0.1" }, inputs: { allowedBranches: "refs/heads/main" }, retryInterval: 5, timeout: 1440 };

    it("creates a task check given in full, keyed by displayName", async () => {
      const { entries, writer } = await applyAll({ environments: { prod: { checks: { tasks: [task] } } } }, base());
      expect(entries.map((e) => e.key)).toEqual(["prod/task:Branch control"]);
      expect(writer.writes()[0].body).toEqual({
        type: TASK_CHECK_TYPE,
        resource: { type: "environment", id: "7", name: "prod" },
        timeout: 1440,
        settings: { displayName: "Branch control", definitionRef: task.definitionRef, inputs: task.inputs, retryInterval: 5 },
      });
    });

    it("matches a live check by displayName and diffs inputs, retryInterval and timeout", async () => {
      const { entries, writer } = await applyAll(
        { environments: { prod: { checks: { tasks: [{ ...task, inputs: { allowedBranches: "refs/heads/release" } }] } } } },
        base([branchControl]),
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ kind: "update", key: "prod/task:Branch control" });
      expect(entries[0].fields?.map((f) => f.field)).toEqual(["inputs", "retryInterval", "timeout"]);
      expect(writer.writes()[0].path).toBe(`${CHECKS}/9`);
    });

    it("reports a live check of a type or task the warden does not model as unmanaged and never deletes it", async () => {
      const routes = base([branchControl, otherType, approval(21)]);
      const { entries, warnings } = await plan({ environments: { prod: { checks: { approval: { minRequiredApprovers: 1 } } } } }, routes, ["environment", "environment-check"]);
      expect(entries.filter((e) => e.kind === "delete" && e.resourceType === "environment-check")).toEqual([]);
      expect(warnings).toEqual([
        "environment prod: task check 'Branch control' is not declared under checks.tasks and is left as it is",
        "environment prod: check 'Something else' is of a type the warden does not manage and is left as it is",
      ]);
    });

    it("a task whose displayName is declared is managed, and then is not an unmanaged warning", async () => {
      const { warnings } = await plan({ environments: { prod: { checks: { tasks: [task] } } } }, base([branchControl]));
      expect(warnings).toEqual([]);
    });
  });

  it("creates the checks of an environment created in the same run, finding its id after the create", async () => {
    const routes = base([], { [`GET ${ENVS}`]: [{ id: 7, name: "prod" }] });
    const config = { environments: { staging: { checks: { approval: { instructions: "Look" } } } } };
    const p = await plan(config, routes);
    expect(p.entries.map((e) => [e.kind, e.resourceType, e.key])).toEqual([
      ["create", "environment", "staging"],
      ["create", "environment-check", "staging/approval"],
    ]);
    const answers = [[{ id: 7, name: "prod" }], [{ id: 7, name: "prod" }, { id: 12, name: "staging" }]];
    const writer = fakeClient({ ...routes, [`GET ${ENVS}`]: () => answers.shift() });
    await environmentId(writer, "Platform", "prod", makeBudget());
    for (const e of p.entries) await cycle.apply({ client: writer, scope: p.scope, budget: makeBudget() }, e);
    expect((writer.writes()[1].body as { resource: unknown }).resource).toEqual({ type: "environment", id: "12", name: "staging" });
  });

  it("refuses two task checks with one displayName on an environment at load", () => {
    const t = { displayName: "Gate", definitionRef: { name: "x" } };
    const issues = policyIssues({ orgs: { acme: { projects: { Platform: { environments: { prod: { checks: { tasks: [t, { ...t, displayName: "gate" }] } } } } } } } });
    expect(issues).toHaveLength(1);
    expect(issues[0].path).toBe("orgs.acme.projects.Platform.environments.prod.checks.tasks[1].displayName");
    expect(issues[0].message).toContain("duplicate displayName");
    expect(policyIssues({ orgs: { acme: { projects: { Platform: { environments: { prod: { checks: { tasks: [t] }, }, qa: { checks: { tasks: [t] } } } } } } } })).toEqual([]);
  });

  it("gives managedCounts for both owned types and the policy path of each field", async () => {
    const { managedCounts, entries, scope } = await plan({ environments: { prod: { checks: { approval: { minRequiredApprovers: 2 }, tasks: [{ displayName: "Branch control", timeout: 5 }] } } } }, base([approval(21), branchControl]));
    expect(managedCounts).toEqual({ environment: 2, "environment-check": 2 });
    const paths = entries.map((e) => [e.key, ...(e.fields ?? []).map((f) => cycle.fieldPath(scope, e, f.field))]);
    expect(paths).toEqual([
      ["prod/approval", "orgs.acme.projects.Platform.environments.prod.checks.approval.minRequiredApprovers"],
      ["prod/task:Branch control", "orgs.acme.projects.Platform.environments.prod.checks.tasks[0].timeout"],
    ]);
  });

  it("environmentId reads the list once and again on a miss", async () => {
    const client = fakeClient({ [`GET ${ENVS}`]: [{ id: 7, name: "prod" }] });
    expect(await environmentId(client, "Platform", "PROD", makeBudget())).toBe(7);
    expect(await environmentId(client, "Platform", "prod", makeBudget())).toBe(7);
    expect(client.calls).toHaveLength(1);
    await expect(environmentId(client, "Platform", "ghost", makeBudget())).rejects.toThrow(/environment 'ghost' was not found/);
    expect(client.calls).toHaveLength(2);
  });
});
