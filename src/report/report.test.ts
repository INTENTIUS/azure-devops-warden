import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import { defineCycle } from "../cycles/_shared.js";
import { fakeClient } from "../cycles/_testutil.js";
import type { GovernanceConfig } from "../config/types.js";
import { runReconcile } from "../reconcile/runner.js";
import { NOT_HELD } from "./not-held.js";
import { buildReport, renderMarkdown } from "./report.js";

const config: GovernanceConfig = {
  orgs: {
    acme: {
      projects: { Platform: { description: "Platform team", pipelineSettings: { enforceJobAuthScope: true, buildsEnabledForForks: false } } },
    },
  },
};

const routes = () => ({
  "GET _apis/projects": [{ id: "p1", name: "Platform", description: "old", visibility: "public" }],
  "GET Platform/_apis/build/generalsettings": { enforceJobAuthScope: false, buildsEnabledForForks: false },
});

describe("not-held table", () => {
  it("has unique ids and a settings page, a documentation URL and a reason on every row", () => {
    expect(new Set(NOT_HELD.map((r) => r.id)).size).toBe(NOT_HELD.length);
    for (const r of NOT_HELD) {
      expect(r.page).not.toBe("");
      expect(r.docs).toMatch(/^https:\/\/learn\.microsoft\.com\//);
      expect(r.why.endsWith(".")).toBe(true);
    }
  });
});

describe("report", () => {
  it("holds the counts a dry run of the same policy and state gives", async () => {
    const cycles = Object.values(CYCLE_REGISTRY);
    const report = await buildReport({ organization: "acme", config, client: fakeClient(routes()), cycles });
    const dry = await runReconcile({ config, client: fakeClient(routes()), cycles, mode: "dry-run" });
    expect(report.held.map((h) => [h.scope, h.cycle, h.drifted])).toEqual(dry.cycles.map((c) => [c.org, c.name, { create: c.counts.create, update: c.counts.update, delete: c.counts.delete }]));
    const settings = report.held.find((h) => h.cycle === "pipeline-settings")!;
    expect(settings).toMatchObject({ declared: 1, matching: 0, drifted: { create: 0, update: 1, delete: 0 } });
    const projects = report.held.find((h) => h.cycle === "projects")!;
    expect(projects).toMatchObject({ declared: 1, matching: 0 });
    expect(report.warnings.map((w) => w.message)).toEqual([expect.stringContaining("project Platform is public")]);
    expect(report.notDeclared.length).toBeGreaterThan(0);
  });

  it("covers every cycle of the registry: each is held or not declared", async () => {
    const report = await buildReport({ organization: "acme", config, client: fakeClient(routes()), cycles: Object.values(CYCLE_REGISTRY) });
    const seen = new Set([...report.held.map((h) => h.cycle), ...report.notDeclared]);
    expect([...seen].sort()).toEqual(Object.keys(CYCLE_REGISTRY).sort());
  });

  it("sends only GET requests", async () => {
    const client = fakeClient(routes());
    await buildReport({ organization: "acme", config, client, cycles: Object.values(CYCLE_REGISTRY) });
    expect(client.calls.length).toBeGreaterThan(0);
    expect(client.writes()).toEqual([]);
  });

  it("marks a cycle that sent a request to a preview area, from the client's version table", async () => {
    const previewCycle = defineCycle({
      name: "preview-probe",
      verb: "policy-guardrail",
      scopeKind: "project",
      ownedTypes: [],
      buildDesired: (scope) => (scope.config.pipelineSettings === undefined ? undefined : { x: {} }),
      fetchLive: ({ client, scope, budget }) => client.get("checkConfigurations", `${scope.project}/_apis/pipelines/checks/configurations`, budget),
      diff: () => ({ entries: [], managedCounts: {} }),
      apply: async () => {},
      fieldPath: () => undefined,
    });
    const client = fakeClient({ ...routes(), "GET Platform/_apis/pipelines/checks/configurations": [] });
    const report = await buildReport({ organization: "acme", config, client, cycles: [CYCLE_REGISTRY["pipeline-settings"], previewCycle] });
    expect(report.held.map((h) => [h.cycle, h.preview])).toEqual([["pipeline-settings", false], ["preview-probe", true]]);
    expect(report.held[1].previewAreas).toEqual(["checkConfigurations"]);
  });

  it("marks environments preview when the environment is yet to be created, since the apply writes its checks through the preview API", async () => {
    const withEnv: GovernanceConfig = { orgs: { acme: { projects: { Platform: { environments: { prod: { checks: { businessHours: { businessDays: ["Monday"] } } } } } } } } };
    const client = fakeClient({ ...routes(), "GET Platform/_apis/distributedtask/environments": [] });
    const report = await buildReport({ organization: "acme", config: withEnv, client, cycles: [CYCLE_REGISTRY.environments] });
    expect(client.calls.some((c) => c.area === "checkConfigurations")).toBe(false);
    expect(report.held).toEqual([expect.objectContaining({ cycle: "environments", preview: true, previewAreas: ["checkConfigurations"] })]);
  });

  it("records a failed read and carries on", async () => {
    const client = fakeClient({ ...routes(), "GET Platform/_apis/build/generalsettings": new Error("boom") });
    const report = await buildReport({ organization: "acme", config, client, cycles: Object.values(CYCLE_REGISTRY) });
    expect(report.failures).toEqual([expect.objectContaining({ cycle: "pipeline-settings", stage: "fetchLive", error: expect.stringContaining("boom") })]);
    expect(report.held.some((h) => h.cycle === "projects")).toBe(true);
  });

  it("carries every not-held row in the Markdown and the JSON, and validates against the schema", async () => {
    const report = await buildReport({ organization: "acme", config, client: fakeClient(routes()), cycles: Object.values(CYCLE_REGISTRY) });
    const md = renderMarkdown(report);
    for (const row of NOT_HELD) {
      expect(md).toContain(row.setting);
      expect(md).toContain(row.page);
      expect(md).toContain(row.docs);
    }
    expect(md).toContain("does not read or write");
    // The list is not everything the warden leaves alone, and the report says so.
    expect(report.notHeldStatement).toContain("not everything the warden leaves alone");
    expect(md).toContain("group membership");
    expect(report.notHeld.map((r) => r.id)).toEqual(NOT_HELD.map((r) => r.id));
    const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../../schemas/report.schema.json", import.meta.url)), "utf-8"));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    expect(validate(JSON.parse(JSON.stringify(report))), JSON.stringify(validate.errors)).toBe(true);
  });
});

describe("the not-held table", () => {
  it("says Advanced Security enablement has only a preview REST API, which the reference documents", () => {
    const rows = NOT_HELD.filter((r) => r.id.startsWith("advanced-security-"));
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.why).not.toContain("no documented REST API");
      expect(r.why).toContain("7.2 preview");
    }
  });
});

describe("CYCLES.md", () => {
  it("carries every not-held row with its page and documentation link", () => {
    const text = readFileSync(fileURLToPath(new URL("../../CYCLES.md", import.meta.url)), "utf-8");
    for (const row of NOT_HELD) {
      expect(text).toContain(row.setting);
      expect(text).toContain(row.page);
      expect(text).toContain(row.docs);
      expect(text).toContain(row.why);
    }
  });
});
