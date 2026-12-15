import { describe, expect, it } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { ProjectConfig } from "../config/types.js";
import { pipelinesCycle as cycle, type ApiDefinition } from "./pipelines.js";
import { definitions, resolveDeclaredPipeline, type Definition } from "./_policies.js";
import { declaredPipeline, splitPipelineRef } from "./_pipelines.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer } from "./_testutil.js";

const DEFS = "Platform/_apis/build/definitions";
const REPOS = "Platform/_apis/git/repositories";

const yaml = (id: number, name: string, o: { path?: string; repo?: string; branch?: string; file?: string } = {}): ApiDefinition => ({
  id,
  name,
  path: o.path ?? "\\",
  revision: 3,
  process: { type: 2, yamlFilename: o.file ?? "/azure-pipelines.yml" },
  repository: { id: `r-${o.repo ?? "api"}`, name: o.repo ?? "api", type: "TfsGit", defaultBranch: o.branch ?? "refs/heads/main" },
});
const classic = (id: number, name: string, path = "\\"): ApiDefinition => ({ id, name, path, revision: 1, process: { type: 1 }, repository: { id: "r-api", name: "api", type: "TfsGit" } });

const LIVE = [yaml(1, "api-ci"), yaml(2, "deploy", { path: "\\team-a" }), yaml(3, "deploy", { path: "\\team-b" }), yaml(4, "stray"), classic(5, "old-build")];
const ROUTES: Record<string, FakeAnswer> = {
  [`GET ${DEFS}`]: LIVE,
  [`GET ${REPOS}`]: [
    { id: "r-api", name: "api" },
    { id: "r-web", name: "web" },
  ],
};

async function plan(config: ProjectConfig, owned: string[] = [], routes: Record<string, FakeAnswer> = ROUTES) {
  const scope = projectScope("Platform", config);
  const client = fakeClient(routes);
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  return { scope, client, ...cycle.diff(desired, live, diffContext(scope, owned)) };
}
const lines = (entries: Array<{ kind: string; key: string; fields?: Array<{ field: string; before: unknown; after: unknown }> }>) =>
  entries.map((e) => `${e.kind} ${e.key}${(e.fields ?? []).map((f) => ` ${f.field}:${JSON.stringify(f.before)}->${JSON.stringify(f.after)}`).join("")}`);

describe("pipelines cycle", () => {
  it("is declared by pipelines, keyed by name or by folder and name, and may delete pipeline", () => {
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.ownedTypes).toEqual(["pipeline"]);
    expect(cycle.buildDesired(projectScope("Platform", {}))).toBeUndefined();
    expect(cycle.buildDesired(projectScope("Platform", { pipelines: { "api-ci": { branch: "main", yamlPath: "ci.yml" }, "\\team-a\\deploy": {} } }))).toEqual({
      "api-ci": { name: "api-ci", branch: "refs/heads/main", yamlPath: "/ci.yml" },
      "\\team-a\\deploy": { name: "deploy", folder: "\\team-a" },
    });
  });

  it("reads full definitions with includeAllProperties", async () => {
    const { client } = await plan({ pipelines: { "api-ci": {} } });
    expect(client.calls[0]).toMatchObject({ method: "GET", path: DEFS, query: { includeAllProperties: true } });
  });

  it("compares only the declared fields, folder and repository without regard to case", async () => {
    expect((await plan({ pipelines: { "API-CI": {} } })).entries).toEqual([]);
    expect((await plan({ pipelines: { "api-ci": { repository: "API", branch: "refs/heads/main", yamlPath: "azure-pipelines.yml" } } })).entries).toEqual([]);
    expect((await plan({ pipelines: { "\\TEAM-A\\deploy": { repository: "api" } } })).entries).toEqual([]);
  });

  it("plans an update of each declared field that differs", async () => {
    const r = await plan({ pipelines: { "api-ci": { folder: "ci", repository: "web", branch: "trunk", yamlPath: "/build.yml" } } });
    expect(lines(r.entries)).toEqual([
      'update api-ci folder:"\\\\"->"\\\\ci" repository:"api"->"web" branch:"refs/heads/main"->"refs/heads/trunk" yamlPath:"/azure-pipelines.yml"->"/build.yml"',
    ]);
    expect(r.errors).toEqual([]);
  });

  it("creates a missing pipeline, and refuses one that lacks a repository or a YAML path", async () => {
    const r = await plan({ pipelines: { new: { repository: "api", yamlPath: "/new.yml" }, bare: { folder: "x" } } });
    expect(lines(r.entries)).toEqual(["create new"]);
    expect(r.errors).toEqual(["pipeline bare does not exist, and creating it needs repository and yamlPath"]);
  });

  it("renames through previously as one update whose first field is name, never a delete and a create", async () => {
    const r = await plan({ pipelines: { "api-build": { previously: "api-ci", yamlPath: "/build.yml" } } }, ["pipeline"]);
    const renames = r.entries.filter((e) => e.key === "api-build");
    expect(lines(renames)).toEqual(['update api-build name:"api-ci"->"api-build" yamlPath:"/azure-pipelines.yml"->"/build.yml"']);
    expect(r.entries.filter((e) => e.kind === "delete").map((e) => e.key)).not.toContain("api-ci");
  });

  it("renames a pipeline whose former name is shared, given with its folder", async () => {
    const r = await plan({ pipelines: { "deploy-a": { previously: "\\team-a\\deploy" } } });
    expect(lines(r.entries)).toEqual(['update deploy-a name:"deploy"->"deploy-a"']);
    expect((r.entries[0].before as { id: number }).id).toBe(2);
  });

  it("deletes an undeclared YAML pipeline only when owned lists pipeline, and counts the YAML pipelines", async () => {
    const declared = { pipelines: { "api-ci": {}, "\\team-a\\deploy": {}, "\\team-b\\deploy": {} } };
    expect((await plan(declared)).entries).toEqual([]);
    const r = await plan(declared, ["pipeline"]);
    expect(lines(r.entries)).toEqual(["delete stray"]);
    expect(r.managedCounts).toEqual({ pipeline: 4 });
  });

  it("names an undeclared pipeline that shares its name by folder in a delete", async () => {
    const r = await plan({ pipelines: { "api-ci": {}, stray: {}, "\\team-a\\deploy": {} } }, ["pipeline"]);
    expect(lines(r.entries)).toEqual(["delete \\team-b\\deploy"]);
  });

  it("reports a classic pipeline and never writes or deletes it", async () => {
    const named = await plan({ pipelines: { "old-build": { yamlPath: "/x.yml" } } }, ["pipeline"]);
    expect(named.entries.filter((e) => e.key.toLowerCase().includes("old-build"))).toEqual([]);
    expect(named.errors).toEqual(["pipeline old-build: \\old-build is a classic pipeline; the warden writes only YAML pipelines and leaves it as it is"]);

    const owned = await plan({ pipelines: { "api-ci": {}, stray: {}, "\\team-a\\deploy": {}, "\\team-b\\deploy": {} } }, ["pipeline"]);
    expect(owned.entries).toEqual([]);
    expect(owned.warnings).toEqual(["classic pipeline old-build is not a YAML pipeline and not removed"]);
    expect((await plan({ pipelines: { "api-ci": {} } })).warnings).toEqual([]);

    const renamed = await plan({ pipelines: { modern: { previously: "old-build" } } });
    expect(renamed.entries).toEqual([]);
    expect(renamed.errors?.[0]).toContain("is a classic pipeline");
  });

  it("refuses a name two pipelines share unless the folder picks one, and a key whose folder disagrees with folder", async () => {
    const r = await plan({ pipelines: { deploy: {} } }, ["pipeline"]);
    expect(r.errors).toEqual(["pipeline deploy names 2 pipelines; give it with its folder, as \\team-a\\deploy, or set folder"]);
    expect(r.entries.filter((e) => e.key.includes("deploy"))).toEqual([]);
    expect((await plan({ pipelines: { deploy: { folder: "\\team-b", yamlPath: "/x.yml" } } })).entries.map((e) => (e.before as { id: number }).id)).toEqual([3]);
    const bad = await plan({ pipelines: { "\\team-a\\deploy": { folder: "\\team-b" } } });
    expect(bad.errors).toEqual(["pipeline \\team-a\\deploy: its key puts it in folder \\team-a and its folder field says \\team-b"]);
  });

  it("reads under the former project name, plans creates in a project that does not exist yet, and errors for an absent one", async () => {
    const notFound = new AzureDevOpsApiError("404", 404, "GET", DEFS);
    const renamed = projectScope("Platform", { previously: "Old", pipelines: { "api-ci": {} } });
    const client = fakeClient({ [`GET ${DEFS}`]: notFound, "GET Old/_apis/build/definitions": LIVE });
    const live = await cycle.fetchLive({ client, scope: renamed, budget: makeBudget() }, cycle.buildDesired(renamed)!);
    expect(live.find((l) => l.name === "api-ci")?.id).toBe(1);
    await expect(plan({ pipelines: { a: {} } }, [], { [`GET ${DEFS}`]: notFound })).rejects.toThrow(/project 'Platform' was not found/);
    const created = await plan({ create: true, pipelines: { a: { repository: "api", yamlPath: "/a.yml" } } }, [], { [`GET ${DEFS}`]: notFound });
    expect(lines(created.entries)).toEqual(["create a"]);
  });

  it("creates a YAML definition with the repository's id, the folder and the branch", async () => {
    const { scope, client, entries } = await plan({ pipelines: { "\\ci\\web-ci": { repository: "web", branch: "main", yamlPath: "ci/web.yml" } } });
    await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
    expect(client.writes()).toEqual([
      {
        method: "POST",
        area: "buildDefinitions",
        path: DEFS,
        query: undefined,
        body: {
          name: "web-ci",
          path: "\\ci",
          type: "build",
          quality: "definition",
          process: { type: 2, yamlFilename: "/ci/web.yml" },
          repository: { id: "r-web", name: "web", type: "TfsGit", defaultBranch: "refs/heads/main" },
        },
      },
    ]);
  });

  it("updates by reading the whole definition and sending it back with its revision: a rename is one PUT", async () => {
    const full = { ...yaml(1, "api-ci"), variables: { keep: { value: "me" } }, triggers: [{ triggerType: "continuousIntegration" }] };
    const routes = { ...ROUTES, [`GET ${DEFS}/1`]: full };
    const { scope, client, entries } = await plan({ pipelines: { "api-build": { previously: "api-ci", folder: "ci", repository: "web", branch: "trunk", yamlPath: "/b.yml" } } }, [], routes);
    await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
    const writes = client.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "PUT", path: `${DEFS}/1` });
    expect(writes[0].body).toEqual({
      ...full,
      name: "api-build",
      path: "\\ci",
      process: { type: 2, yamlFilename: "/b.yml" },
      repository: { id: "r-web", name: "web", type: "TfsGit", defaultBranch: "refs/heads/trunk" },
    });
    expect((writes[0].body as { revision: number }).revision).toBe(3);
  });

  it("deletes by id", async () => {
    const { scope, client, entries } = await plan({ pipelines: { "api-ci": {}, "\\team-a\\deploy": {}, "\\team-b\\deploy": {} } }, ["pipeline"]);
    await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]);
    expect(client.writes()).toEqual([{ method: "DELETE", area: "buildDefinitions", path: `${DEFS}/4`, query: undefined, body: undefined }]);
  });

  it("drops the run's cached definition list after a write, so later cycles read the new state", async () => {
    let served = [yaml(1, "api-ci")];
    const client = fakeClient({ [`GET ${DEFS}`]: () => served, [`GET ${REPOS}`]: [{ id: "r-api", name: "api" }] });
    const scope = projectScope("Platform", { pipelines: { fresh: { repository: "api", yamlPath: "/f.yml" } } });
    expect((await definitions(client, "Platform", makeBudget())).map((d) => d.name)).toEqual(["api-ci"]);
    served = [...served, yaml(9, "fresh")];
    await cycle.apply({ client, scope, budget: makeBudget() }, { kind: "create", resourceType: "pipeline", key: "fresh", after: cycle.buildDesired(scope)!.fresh });
    expect((await definitions(client, "Platform", makeBudget())).map((d) => d.name)).toEqual(["api-ci", "fresh"]);
  });

  it("gives each field's policy path, and previously for a rename", async () => {
    const scope = projectScope("Platform", {});
    const entry = { kind: "update" as const, resourceType: "pipeline", key: "build" };
    expect(cycle.fieldPath(scope, entry, "yamlPath")).toBe("orgs.acme.projects.Platform.pipelines.build.yamlPath");
    expect(cycle.fieldPath(scope, entry, "name")).toBe("orgs.acme.projects.Platform.pipelines.build.previously");
  });

  it("dumps the YAML pipelines by name, or by folder and name when shared, and notes classic ones", async () => {
    const gh: ApiDefinition = { ...yaml(6, "gh-ci", { path: "\\ext" }), repository: { id: "x/y", name: "x/y", type: "GitHub", defaultBranch: "refs/heads/main" } };
    const client = fakeClient({ [`GET ${DEFS}`]: [...LIVE, gh, { ...yaml(7, "draft"), quality: "draft" }] });
    const part = await cycle.dump!({ client, scope: projectScope("Platform", {}), budget: makeBudget(), projects: ["Platform"] });
    expect(part.config).toEqual({
      pipelines: {
        "api-ci": { repository: "api", branch: "main", yamlPath: "/azure-pipelines.yml" },
        "\\team-a\\deploy": { repository: "api", branch: "main", yamlPath: "/azure-pipelines.yml" },
        "\\team-b\\deploy": { repository: "api", branch: "main", yamlPath: "/azure-pipelines.yml" },
        stray: { repository: "api", branch: "main", yamlPath: "/azure-pipelines.yml" },
        "gh-ci": { folder: "\\ext", yamlPath: "/azure-pipelines.yml" },
      },
    });
    expect(part.notes).toEqual([
      "pipeline gh-ci reads a GitHub repository, which the policy cannot name, so its repository and branch are not written",
      "classic pipeline old-build: the warden writes only YAML pipelines",
    ]);
  });
});

describe("pipeline names the pipelines cycle has yet to write", () => {
  const defs: Definition[] = [
    { id: 1, name: "api-ci", path: "\\" },
    { id: 2, name: "deploy", path: "\\team-a" },
    { id: 3, name: "deploy", path: "\\team-b" },
  ] as Definition[];
  const scope = projectScope("Platform", {
    pipelines: { "api-build": { previously: "api-ci" }, fresh: { repository: "api", yamlPath: "/f.yml" }, moved: { folder: "\\ci" } },
  });

  it("splits a reference into folder and name", () => {
    expect(splitPipelineRef("\\team\\deploy")).toEqual({ folder: "\\team", name: "deploy" });
    expect(splitPipelineRef("deploy")).toEqual({ name: "deploy" });
    expect(declaredPipeline(scope, "\\ci\\moved")?.key).toBe("moved");
    expect(declaredPipeline(scope, "\\other\\moved")).toBeUndefined();
  });

  it("resolves a pipeline about to be renamed to the definition it renames, plans one about to be created, and keeps other errors", () => {
    expect(resolveDeclaredPipeline(defs, "api-ci", scope)).toEqual({ ok: defs[0] });
    expect(resolveDeclaredPipeline(defs, "api-build", scope)).toEqual({ ok: defs[0] });
    expect(resolveDeclaredPipeline(defs, "fresh", scope)).toEqual({ planned: "pipeline 'fresh' does not exist yet; the pipelines cycle creates it first in an apply" });
    expect(resolveDeclaredPipeline(defs, "nope", scope)).toEqual({ error: "pipeline 'nope' was not found in project 'Platform'" });
    expect("error" in resolveDeclaredPipeline(defs, "deploy", scope)).toBe(true);
  });
});
