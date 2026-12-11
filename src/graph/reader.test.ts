import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { readGovernance } from "./reader.js";
import read from "./entry.js";

const POLICY = `
orgs:
  acme:
    owned: [branch-policy]
    projects:
      Platform:
        branchPolicies:
          - { type: minimum-reviewers, refName: main, isBlocking: true }
        repoPolicies:
          - { type: maximum-file-size, maximumGitBlobSizeInBytes: 1048576 }
        serviceConnections:
          deploy: { type: azurerm }
        environments:
          prod: {}
        repos:
          api:
            defaultBranch: main
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: api-ci }
      Payments:
        repos:
          api: {}
        variableGroups:
          shared: {}
`;

const edge = (g: ReturnType<typeof readGovernance>, from: string, to: string) => g.edges.find((e) => e.from === from && e.to === to);

describe("readGovernance", () => {
  const g = readGovernance(parse(POLICY), "governance.yml");

  test("node ids carry the organization and the project", () => {
    expect(g.nodes.map((n) => n.id).sort()).toEqual([
      "connection/acme/Platform/deploy",
      "environment/acme/Platform/prod",
      "org/acme",
      "policy/acme/Platform/*/maximum-file-size",
      "policy/acme/Platform/*/minimum-reviewers:refs/heads/main",
      "policy/acme/Platform/api/build-validation:refs/heads/main:api-ci",
      "project/acme/Payments",
      "project/acme/Platform",
      "repo/acme/Payments/api",
      "repo/acme/Platform/api",
    ]);
    expect(g.groups.byStack.acme).toHaveLength(g.nodes.length);
    expect(g.groups.byLexicon["azure-devops-warden"]).toHaveLength(g.nodes.length);
  });

  test("two projects that each declare a repository named api give two nodes", () => {
    const apis = g.nodes.filter((n) => n.kind === "Repo" && n.attrs.name === "api");
    expect(apis.map((n) => n.id)).toEqual(["repo/acme/Platform/api", "repo/acme/Payments/api"]);
  });

  test("edges: project to org, repo to project, policy to its repo or project, connection to project", () => {
    expect(edge(g, "project/acme/Platform", "org/acme")).toBeDefined();
    expect(edge(g, "project/acme/Payments", "org/acme")).toBeDefined();
    expect(edge(g, "repo/acme/Platform/api", "project/acme/Platform")).toBeDefined();
    expect(edge(g, "repo/acme/Payments/api", "project/acme/Payments")).toBeDefined();
    expect(edge(g, "policy/acme/Platform/*/minimum-reviewers:refs/heads/main", "project/acme/Platform")).toBeDefined();
    expect(edge(g, "policy/acme/Platform/*/maximum-file-size", "project/acme/Platform")?.viaAttr).toBe("repoPolicies");
    expect(edge(g, "policy/acme/Platform/api/build-validation:refs/heads/main:api-ci", "repo/acme/Platform/api")).toBeDefined();
    expect(edge(g, "connection/acme/Platform/deploy", "project/acme/Platform")).toBeDefined();
    expect(edge(g, "environment/acme/Platform/prod", "project/acme/Platform")).toBeDefined();
    expect(g.edges).toHaveLength(9);
  });

  test("a policy's key is its type and scope, with path filters and reviewers only where several entries of one list share those", () => {
    const doc = parse(`
orgs:
  acme:
    projects:
      Platform:
        branchPolicies:
          - { type: minimum-reviewers, matchKind: defaultBranch }
          - { type: comment-resolution, refName: release, matchKind: prefix }
          - { type: required-reviewers, refName: main, reviewers: [Zed, alice], pathFilters: [/src/*] }
          - { type: required-reviewers, refName: main, reviewers: [bob], pathFilters: [/src/*] }
          - { type: required-reviewers, refName: main, reviewers: [carol], pathFilters: [/docs/*, "!/docs/old/*"] }
          - { type: status-check, refName: main, statusName: scan }
`);
    const keys = readGovernance(doc).nodes.filter((n) => n.kind === "BranchPolicy").map((n) => n.attrs.key);
    expect(keys).toEqual([
      "minimum-reviewers:<default>",
      "comment-resolution:refs/heads/release*",
      "required-reviewers:refs/heads/main:paths=/src/*:reviewers=alice;Zed",
      "required-reviewers:refs/heads/main:paths=/src/*:reviewers=bob",
      "required-reviewers:refs/heads/main:paths=/docs/*;!/docs/old/*",
      "status-check:refs/heads/main:/scan",
    ]);
  });

  test("sections the reader does not know draw nothing", () => {
    expect(g.nodes.some((n) => n.id.includes("shared"))).toBe(false);
  });

  test("the IR is held as a snapshot", () => {
    expect(g).toMatchSnapshot();
  });

  test("a document with no orgs is an empty graph", () => {
    expect(readGovernance(undefined).nodes).toEqual([]);
    expect(readGovernance({}).nodes).toEqual([]);
  });
});

describe("the reader module", () => {
  const dir = mkdtempSync(join(tmpdir(), "adow-graph-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const member = (name: string, files: Record<string, string>): string => {
    const d = join(dir, name);
    mkdirSync(d);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text);
    return d;
  };
  const TS = `export default ${JSON.stringify(parse(POLICY))};\n`;

  test("reads governance.yml from the member's directory", async () => {
    const d = member("yml", { "governance.yml": POLICY });
    expect((await read({ dir: d, config: { file: "governance.yml" } })).nodes).toHaveLength(10);
  });

  test("a member holding only governance.ts draws the same graph as the YAML", async () => {
    const yml = await read({ dir: member("a", { "governance.yml": POLICY }), config: { file: "governance.yml" } });
    const ts = await read({ dir: member("b", { "governance.ts": TS }), config: { file: "governance.yml" } });
    const strip = (g: typeof yml) => ({ ...g, nodes: g.nodes.map(({ sourceLoc, ...n }) => n) });
    expect(strip(ts)).toEqual(strip(yml));
    expect(ts.nodes[0].sourceLoc).toEqual({ file: "governance.ts" });
  });

  test("a governance.ts that is not data is a reader error naming the expression, not an empty graph", async () => {
    const d = member("nd", {
      "governance.ts": "export default { orgs: { acme: { projects: { Platform: { previously: process.env.OLD_NAME } } } } };\n",
    });
    await expect(read({ dir: d, config: { file: "governance.yml" } })).rejects.toThrow(/governance\.ts is not data .*1:\d+ - ambient "process" read/);
  });

  test("a directory with no policy file is an error", async () => {
    await expect(read({ dir: member("none", {}), config: { file: "governance.yml" } })).rejects.toThrow(/governance\.yml/);
  });

  test("a misspelled field is refused with its path", async () => {
    const d = member("typo", { "governance.yml": "orgs:\n  acme:\n    projcts: {}\n" });
    await expect(read({ dir: d, config: {} })).rejects.toThrow(/projcts/);
  });

  test("makes no network call", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("the graph reader called fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      await read({ dir: member("net-yml", { "governance.yml": POLICY }), config: {} });
      await read({ dir: member("net-ts", { "governance.ts": TS }), config: {} });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the reader's output against chant's graph schema", () => {
  // chant-graph/v1, the schema `chant graph --format ir` output follows. chant
  // does not export the file, so it is read beside the workspace schemas it does.
  const workspaceSchema = createRequire(import.meta.url).resolve("@intentius/chant/workspace/workspace-kinds.schema.json");
  const graphSchema = JSON.parse(readFileSync(join(dirname(workspaceSchema), "..", "graph-schema", "graph.schema.json"), "utf-8"));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addSchema(graphSchema);
  const validate = ajv.compile({ $ref: `${graphSchema.$id}#/$defs/GraphIR` });

  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const kind = JSON.parse(readFileSync(join(root, "workspace-kinds.json"), "utf-8")).kinds[0];

  test("the example policy's graph is GraphIR", async () => {
    const example = await read({ dir: join(root, "examples"), config: kind.graph.config });
    expect(example.nodes.length).toBeGreaterThan(0);
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  test("the fixture policy's graph is GraphIR", () => {
    const g = readGovernance(parse(POLICY), "governance.yml");
    expect(validate(g), JSON.stringify(validate.errors)).toBe(true);
  });

  test("the schema refuses a misspelled node field", () => {
    const bad = structuredClone(readGovernance(parse(POLICY))) as any;
    bad.nodes[0].attributes = bad.nodes[0].attrs;
    expect(validate(bad)).toBe(false);
  });
});

describe("readGovernance: shared service connections", () => {
  const g = readGovernance(
    parse(`
orgs:
  acme:
    projects:
      Platform:
        serviceConnections:
          deploy: { type: azurerm, sharedWith: [Data, Platform, Ops] }
      Data: {}
`),
  );

  test("a connection has an edge to each project it is shared into, and an undeclared project gets a node", () => {
    expect(edge(g, "connection/acme/Platform/deploy", "project/acme/Data")).toMatchObject({ viaAttr: "sharedWith" });
    expect(edge(g, "connection/acme/Platform/deploy", "project/acme/Ops")).toMatchObject({ viaAttr: "sharedWith" });
    expect(g.nodes.filter((n) => n.id === "project/acme/Data")).toHaveLength(1);
    expect(g.nodes.find((n) => n.id === "project/acme/Ops")?.kind).toBe("Project");
    expect(g.edges.filter((e) => e.viaAttr === "sharedWith")).toHaveLength(2);
  });
});

describe("an environment with checks", () => {
  test("is one Environment node carrying its description, and its checks add no node", () => {
    const doc = { orgs: { acme: { projects: { Platform: { environments: { prod: { description: "Live", checks: { approval: { approvers: ["Release Approvers"] }, tasks: [{ displayName: "Gate" }] } } } } } } } };
    const g = readGovernance(doc);
    const env = g.nodes.filter((n) => n.kind === "Environment");
    expect(env).toHaveLength(1);
    expect(env[0]).toMatchObject({ id: "environment/acme/Platform/prod", attrs: { name: "prod", description: "Live" } });
    expect(g.nodes).toHaveLength(3);
  });
});
