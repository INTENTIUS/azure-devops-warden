import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../config/types.js";
import { pipelinePermissionsCycle as cycle } from "./pipeline-permissions.js";
import { buildReport } from "../report/report.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer } from "./_testutil.js";

const P = "Platform/_apis/pipelines/pipelinepermissions";
const DEFS = [
  { id: 11, name: "deploy-api", path: "\\" },
  { id: 12, name: "build-api", path: "\\" },
  { id: 13, name: "deploy-web", path: "\\" },
  { id: 14, name: "deploy-web", path: "\\legacy" },
];
const permissions = (all: boolean | undefined, ids: number[]) => ({
  ...(all === undefined ? {} : { allPipelines: { authorized: all } }),
  pipelines: ids.map((id) => ({ id, authorized: true })),
});

const BASE: Record<string, FakeAnswer> = {
  "GET Platform/_apis/serviceendpoint/endpoints": [{ id: "ep-1", name: "azure-prod" }],
  "GET Platform/_apis/distributedtask/environments": [{ id: 5, name: "prod" }],
  "GET Platform/_apis/distributedtask/variablegroups": [{ id: 7, name: "app-settings" }],
  "GET Platform/_apis/distributedtask/queues": [{ id: 3, name: "build" }],
  "GET Platform/_apis/git/repositories": [{ id: "repo-1", name: "api" }],
  "GET _apis/projects": [{ id: "proj-1", name: "Platform" }],
  "GET Platform/_apis/build/definitions": DEFS,
};

async function plan(config: ProjectConfig, routes: Record<string, FakeAnswer> = {}) {
  const scope = projectScope("Platform", config);
  const client = fakeClient({ ...BASE, ...routes });
  const desired = cycle.buildDesired(scope);
  if (desired === undefined) return { scope, client, desired, entries: [], warnings: [], errors: [] as string[] };
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  const d = cycle.diff(desired, live, diffContext(scope));
  return { scope, client, desired, entries: d.entries, warnings: d.warnings ?? [], errors: d.errors ?? [] };
}

const summary = (r: { entries: Array<{ key: string; fields?: Array<{ field: string; before: unknown; after: unknown }> }> }) =>
  r.entries.map((e) => `${e.key}: ${(e.fields ?? []).map((f) => `${f.field} ${JSON.stringify(f.before)}->${JSON.stringify(f.after)}`).join(", ")}`);

describe("pipeline-permissions cycle", () => {
  it("runs on the identity-assignment verb and deletes nothing", () => {
    expect(cycle.verb).toBe("identity-assignment");
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.ownedTypes).toEqual([]);
  });

  it("is declared by pipelines on a resource, and an absent field is not managed", async () => {
    expect(cycle.buildDesired(projectScope("Platform", {}))).toBeUndefined();
    expect(cycle.buildDesired(projectScope("Platform", { serviceConnections: { x: { type: "generic" } } }))).toBeUndefined();
    const r = await plan({ serviceConnections: { "azure-prod": { description: "d" } } });
    expect(r.client.calls).toEqual([]);
    expect(r.entries).toEqual([]);
  });

  it("reads the permission of each resource under its api resource type", async () => {
    const r = await plan(
      {
        serviceConnections: { "azure-prod": { pipelines: "all" } },
        environments: { prod: { pipelines: "all" } },
        variableGroups: { "app-settings": { pipelines: "all" } },
        agentQueues: { build: { pipelines: "all" } },
        repos: { api: { pipelines: "all" } },
      },
      {
        [`GET ${P}/endpoint/ep-1`]: permissions(true, []),
        [`GET ${P}/environment/5`]: permissions(true, []),
        [`GET ${P}/variablegroup/7`]: permissions(true, []),
        [`GET ${P}/queue/3`]: permissions(true, []),
        [`GET ${P}/repository/proj-1.repo-1`]: permissions(true, []),
      },
    );
    expect(r.entries).toEqual([]);
    expect(r.client.calls.filter((c) => c.path.includes("pipelinepermissions")).map((c) => c.path)).toEqual([
      `${P}/endpoint/ep-1`,
      `${P}/environment/5`,
      `${P}/variablegroup/7`,
      `${P}/queue/3`,
      `${P}/repository/proj-1.repo-1`,
    ]);
    expect(r.client.calls.every((c) => c.area !== "pipelinePermissions" || c.method === "GET")).toBe(true);
  });

  it("opens a closed resource when the policy says all", async () => {
    const r = await plan({ environments: { prod: { pipelines: "all" } } }, { [`GET ${P}/environment/5`]: permissions(false, [11]) });
    expect(summary(r)).toEqual(["environment/prod: allPipelines false->true"]);
    await cycle.apply({ client: r.client, scope: r.scope, budget: makeBudget() }, r.entries[0]);
    expect(r.client.writes()).toEqual([expect.objectContaining({ method: "PATCH", area: "pipelinePermissions", path: `${P}/environment/5`, body: { allPipelines: { authorized: true } } })]);
  });

  it("closes open access when the policy lists pipelines, and says so", async () => {
    const r = await plan({ serviceConnections: { "azure-prod": { pipelines: ["deploy-api"] } } }, { [`GET ${P}/endpoint/ep-1`]: permissions(true, []) });
    expect(summary(r)).toEqual(['service-connection/azure-prod: allPipelines true->false, pipelines []->["deploy-api"]']);
    expect(r.warnings).toEqual(["service connection 'azure-prod' is open to all pipelines and the policy lists pipelines: open access is being closed"]);
    await cycle.apply({ client: r.client, scope: r.scope, budget: makeBudget() }, r.entries[0]);
    expect(r.client.writes()[0].body).toEqual({ allPipelines: { authorized: false }, pipelines: [{ id: 11, authorized: true }] });
  });

  it("adds a pipeline and de-authorizes one the list leaves out in the same write", async () => {
    const r = await plan({ variableGroups: { "app-settings": { pipelines: ["deploy-api", "build-api"] } } }, { [`GET ${P}/variablegroup/7`]: permissions(false, [11, 13]) });
    expect(summary(r)).toEqual(['variable-group/app-settings: pipelines ["deploy-api","deploy-web"]->["build-api","deploy-api"]']);
    await cycle.apply({ client: r.client, scope: r.scope, budget: makeBudget() }, r.entries[0]);
    expect(r.client.writes()[0].body).toEqual({
      pipelines: [
        { id: 12, authorized: true },
        { id: 13, authorized: false },
      ],
    });
  });

  it("removes every pipeline for an empty list, and plans nothing when the sets match", async () => {
    const empty = await plan({ agentQueues: { build: { pipelines: [] } } }, { [`GET ${P}/queue/3`]: permissions(false, [12]) });
    expect(summary(empty)).toEqual(['agent-queue/build: pipelines ["build-api"]->[]']);
    const same = await plan({ agentQueues: { build: { pipelines: ["BUILD-API"] } } }, { [`GET ${P}/queue/3`]: permissions(false, [12]) });
    expect(same.entries).toEqual([]);
  });

  it("ignores a pipeline that is listed with authorized false", async () => {
    const r = await plan(
      { agentQueues: { build: { pipelines: ["build-api"] } } },
      { [`GET ${P}/queue/3`]: { allPipelines: { authorized: false }, pipelines: [{ id: 12, authorized: true }, { id: 11, authorized: false }] } },
    );
    expect(r.entries).toEqual([]);
  });

  it("treats a resource with no permission record as closed", async () => {
    const r = await plan({ environments: { prod: { pipelines: ["deploy-api"] } } }, { [`GET ${P}/environment/5`]: permissions(undefined, []) });
    expect(summary(r)).toEqual(['environment/prod: pipelines []->["deploy-api"]']);
  });

  it("names an unknown pipeline and still reconciles the other resources", async () => {
    const r = await plan(
      { environments: { prod: { pipelines: ["deploy-api", "ghost"] } }, agentQueues: { build: { pipelines: "all" } } },
      { [`GET ${P}/environment/5`]: permissions(false, []), [`GET ${P}/queue/3`]: permissions(false, []) },
    );
    expect(r.errors).toEqual(["environment 'prod': pipeline 'ghost' was not found in project 'Platform'"]);
    expect(summary(r)).toEqual(["agent-queue/build: allPipelines false->true"]);
  });

  it("asks for the folder when two pipelines share a name", async () => {
    const r = await plan({ environments: { prod: { pipelines: ["deploy-web"] } } }, { [`GET ${P}/environment/5`]: permissions(false, []) });
    expect(r.errors[0]).toContain("pipeline 'deploy-web' names 2 pipelines");
    const ok = await plan({ environments: { prod: { pipelines: ["\\legacy\\deploy-web"] } } }, { [`GET ${P}/environment/5`]: permissions(false, []) });
    expect(summary(ok)).toEqual(['environment/prod: pipelines []->["deploy-web"]']);
    expect(ok.entries[0].after).toEqual({ allPipelines: false, ids: [14] });
  });

  it("warns about a resource that does not exist yet and plans nothing for it", async () => {
    const r = await plan({ environments: { staging: { pipelines: "all" } } });
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual(["environment 'staging' does not exist yet; its pipeline permissions are planned once it does"]);
  });

  it("does not read the build definitions when no name needs resolving", async () => {
    const r = await plan({ environments: { prod: { pipelines: "all" } } }, { [`GET ${P}/environment/5`]: permissions(false, []) });
    expect(r.client.calls.some((c) => c.area === "buildDefinitions")).toBe(false);
  });

  it("gives the policy path of the field", async () => {
    const r = await plan({ serviceConnections: { "azure-prod": { pipelines: ["deploy-api"] } } }, { [`GET ${P}/endpoint/ep-1`]: permissions(true, []) });
    expect(cycle.fieldPath(r.scope, r.entries[0], "pipelines")).toBe("orgs.acme.projects.Platform.serviceConnections[\"azure-prod\"].pipelines");
    expect(cycle.fieldPath(r.scope, { ...r.entries[0], key: "repository/api" }, "allPipelines")).toBe("orgs.acme.projects.Platform.repos.api.pipelines");
  });

  describe("dump", () => {
    const dumpRoutes: Record<string, FakeAnswer> = {
      "GET Platform/_apis/serviceendpoint/endpoints": [{ id: "ep-1", name: "azure-prod" }],
      "GET Platform/_apis/distributedtask/environments": [{ id: 5, name: "prod" }],
      "GET Platform/_apis/distributedtask/variablegroups": [
        { id: 7, name: "app-settings", type: "Vsts" },
        { id: 8, name: "vault", type: "AzureKeyVault" },
      ],
      "GET Platform/_apis/distributedtask/queues": [
        { id: 3, name: "Self Hosted", pool: { name: "Self Hosted" } },
        { id: 4, name: "Azure Pipelines", pool: { name: "Azure Pipelines", isHosted: true } },
        { id: 6, name: "Auto", pool: { name: "Auto" } },
      ],
      "GET _apis/distributedtask/pools": [{ id: 1, name: "Self Hosted" }, { id: 2, name: "Auto", autoProvision: true }],
      "GET Platform/_apis/git/repositories": [{ id: "repo-1", name: "api" }],
      "GET _apis/projects": [{ id: "proj-1", name: "Platform" }],
      "GET Platform/_apis/build/definitions": DEFS,
      [`GET ${P}/endpoint/ep-1`]: permissions(true, []),
      [`GET ${P}/environment/5`]: permissions(false, []),
      [`GET ${P}/variablegroup/7`]: permissions(false, [14, 11]),
      [`GET ${P}/queue/3`]: permissions(false, [12]),
      [`GET ${P}/repository/proj-1.repo-1`]: permissions(false, [13]),
    };

    it("writes only pipelines, skipping Key Vault groups and hosted or provisioned queues", async () => {
      const client = fakeClient(dumpRoutes);
      const part = await cycle.dump!({ client, scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
      expect(part.config).toEqual({
        serviceConnections: { "azure-prod": { pipelines: "all" } },
        environments: { prod: { pipelines: [] } },
        variableGroups: { "app-settings": { pipelines: ["\\legacy\\deploy-web", "deploy-api"] } },
        agentQueues: { "Self Hosted": { pipelines: ["build-api"] } },
        repos: { api: { pipelines: ["\\deploy-web"] } },
      });
      expect(part.notes ?? []).toEqual([]);
      expect(client.writes()).toEqual([]);
    });

    it("reconciles to no changes against the state it was read from", async () => {
      const part = await cycle.dump!({ client: fakeClient(dumpRoutes), scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
      const r = await plan(part.config as ProjectConfig, dumpRoutes);
      expect(r.errors).toEqual([]);
      expect(r.entries).toEqual([]);
    });

    it("leaves out a resource whose authorized pipeline has no name, and says so", async () => {
      const routes = { ...dumpRoutes, [`GET ${P}/environment/5`]: permissions(false, [99]) };
      const part = await cycle.dump!({ client: fakeClient(routes), scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
      expect((part.config as ProjectConfig).environments).toBeUndefined();
      expect(part.notes).toEqual([expect.stringContaining("environment prod: an authorized pipeline has no name")]);
    });
  });

  it("counts one declared object per resource with pipelines, which is what report holds", async () => {
    const config: ProjectConfig = { environments: { prod: { pipelines: "all" }, qa: { description: "x" } }, agentQueues: { build: { pipelines: [] } } };
    const desired = cycle.buildDesired(projectScope("Platform", config))!;
    expect(cycle.declaredObjects).toBeUndefined();
    expect(Object.keys(desired)).toEqual(["environment/prod", "agent-queue/build"]);
    const report = await buildReport({
      organization: "acme",
      config: { orgs: { acme: { projects: { Platform: config } } } },
      client: fakeClient({ ...BASE, [`GET ${P}/environment/5`]: permissions(true, []), [`GET ${P}/queue/3`]: permissions(false, [12]) }),
      cycles: [cycle],
    });
    expect(report.held).toEqual([expect.objectContaining({ cycle: "pipeline-permissions", declared: 2, matching: 1, drifted: { create: 0, update: 1, delete: 0 } })]);
  });
});
