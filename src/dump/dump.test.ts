import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseDumpArgs } from "../cli/dump.js";
import { assertValidPolicy } from "../config/validate.js";
import { defineCycle } from "../reconcile/cycle.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import { ReadOnlyViolationError } from "../reconcile/read-only.js";
import { UnknownProjectError } from "../repos-list.js";
import { serviceConnectionsCycle } from "../cycles/service-connections.js";
import { variableGroupsCycle } from "../cycles/variable-groups.js";
import { fakeClient, makeBudget, projectScope } from "../cycles/_testutil.js";
import { dumpPolicy, mergeInto } from "./dump.js";
import { formatPolicy, sortedValue } from "./format.js";

const PROJECTS = { "GET _apis/projects": [{ id: "p1", name: "Platform" }, { id: "p2", name: "Data" }] };

const base = { verb: "org-unit" as const, ownedTypes: [], buildDesired: () => undefined, fetchLive: async () => ({}), diff: () => ({ entries: [], managedCounts: {} }), apply: async () => {}, fieldPath: () => undefined };

const orgCycle = defineCycle({
  ...base,
  name: "org-thing",
  scopeKind: "org",
  dump: async ({ projects }) => ({ config: { agentPools: { Build: { autoUpdate: true } }, projects: Object.fromEntries(projects.map((p) => [p, { description: `about ${p}` }])) }, notes: ["one org note"] }),
});

const projectCycle = defineCycle({
  ...base,
  name: "project-thing",
  scopeKind: "project",
  dump: async ({ scope }) => ({ config: { repos: { [`${scope.project.toLowerCase()}-api`]: { defaultBranch: "main" } } }, notes: scope.project === "Data" ? ["one project note"] : [] }),
});

const secondProjectCycle = defineCycle({
  ...base,
  name: "second-thing",
  scopeKind: "project",
  dump: async ({ scope }) => ({ config: { repos: { [`${scope.project.toLowerCase()}-api`]: { archived: true } } } }),
});

const noDump = defineCycle({ ...base, name: "no-dump", scopeKind: "project" });

const writer = defineCycle({
  ...base,
  name: "writer",
  scopeKind: "project",
  dump: async ({ client, budget }) => {
    await client.send("POST", "repositories", "Platform/_apis/git/repositories", {}, budget);
    return { config: {} };
  },
});

describe("dumpPolicy", () => {
  it("runs an organization cycle once and a project cycle per project, and merges the parts", async () => {
    const client = fakeClient(PROJECTS);
    const cycles: AnyCycle[] = [orgCycle, projectCycle, secondProjectCycle, noDump];
    const { config, notes } = await dumpPolicy({ client, budget: makeBudget(), cycles, projects: ["data", "Platform"] });
    expect(config).toEqual({
      orgs: {
        acme: {
          agentPools: { Build: { autoUpdate: true } },
          projects: {
            Data: { description: "about Data", repos: { "data-api": { defaultBranch: "main", archived: true } } },
            Platform: { description: "about Platform", repos: { "platform-api": { defaultBranch: "main", archived: true } } },
          },
        },
      },
    });
    expect(notes).toEqual(["acme org-thing: one org note", "Data project-thing: one project note", "no-dump: this cycle does not write a dump, so its sections are left out"]);
    expect(client.writes()).toEqual([]);
  });

  it("never writes owned", async () => {
    const owning = defineCycle({ ...base, name: "owning", scopeKind: "org", dump: async () => ({ config: { owned: ["repo"] } }) });
    const { config } = await dumpPolicy({ client: fakeClient(PROJECTS), budget: makeBudget(), cycles: [owning], projects: ["Platform"] });
    expect(config.orgs!.acme.owned).toBeUndefined();
  });

  it("refuses a project the identity cannot read, before any cycle runs", async () => {
    const client = fakeClient(PROJECTS);
    await expect(dumpPolicy({ client, budget: makeBudget(), cycles: [projectCycle], projects: ["Nope"] })).rejects.toBeInstanceOf(UnknownProjectError);
    expect(client.calls.map((c) => c.path)).toEqual(["_apis/projects"]);
  });

  it("gives a cycle's dump a client that refuses a write", async () => {
    const client = fakeClient(PROJECTS);
    await expect(dumpPolicy({ client, budget: makeBudget(), cycles: [writer], projects: ["Platform"] })).rejects.toBeInstanceOf(ReadOnlyViolationError);
    expect(client.writes()).toEqual([]);
  });
});

describe("mergeInto", () => {
  it("merges objects key by key and lets a later list or scalar replace", () => {
    expect(mergeInto({ a: { b: 1 }, l: [1] }, { a: { c: 2 }, l: [2], u: undefined })).toEqual({ a: { b: 1, c: 2 }, l: [2] });
  });
});

describe("formatPolicy", () => {
  const config = { orgs: { acme: { projects: { b: { description: "x" }, a: { repos: { z: {}, y: { defaultBranch: "main" } } } } } } };

  it("sorts keys at every level and keeps list order", () => {
    expect(JSON.stringify(sortedValue({ b: 1, a: { d: [3, 1], c: undefined } }))).toBe('{"a":{"d":[3,1]},"b":1}');
    const text = formatPolicy(config, [], "yml");
    expect(text.indexOf("a:")).toBeLessThan(text.indexOf("b:"));
    expect(text.indexOf("y:")).toBeLessThan(text.indexOf("z:"));
    expect(formatPolicy(config, [], "yml")).toBe(text);
  });

  it("puts the notes first as comments, one line each, and parses back to the policy", () => {
    const text = formatPolicy(config, ["first\nsecond"], "yml");
    expect(text.split("\n").filter((l) => l.startsWith("#"))).toContain("#   first");
    expect(text.split("\n").filter((l) => !l.startsWith("#") && /first|second/.test(l))).toEqual([]);
    const parsed = parseYaml(text);
    expect(parsed).toEqual(sortedValue(config));
    assertValidPolicy(parsed, "dump.yml");
  });

  it("writes a module that satisfies GovernanceConfig", () => {
    const text = formatPolicy(config, ["a note"], "ts");
    expect(text.startsWith("// Written by azure-devops-warden dump")).toBe(true);
    expect(text).toContain("//   a note\n");
    expect(text).toContain('import type { GovernanceConfig } from "@intentius/azure-devops-warden";');
    expect(text.trimEnd().endsWith("} satisfies GovernanceConfig;")).toBe(true);
  });
});

describe("parseDumpArgs", () => {
  it("needs --project, and takes the format from --out", () => {
    expect(() => parseDumpArgs([])).toThrow("--project is required");
    expect(parseDumpArgs(["--project", "A,B"])).toEqual({ projects: ["A", "B"], cycles: undefined, out: undefined, format: "yml" });
    expect(parseDumpArgs(["--project=A", "--out", "p.ts"]).format).toBe("ts");
    expect(parseDumpArgs(["--project=A", "--out", "p.ts", "--format", "yml"]).format).toBe("yml");
    expect(() => parseDumpArgs(["--project", "A", "--format", "json"])).toThrow("--format must be yml or ts");
    expect(() => parseDumpArgs(["--project", "A", "--project", "B"])).toThrow("more than once");
    expect(() => parseDumpArgs(["--project", "A", "--mode", "apply"])).toThrow("unknown flag for dump: --mode");
  });
});

describe("secrets in a cycle's dump", () => {
  it("variable-groups writes a secret variable as secret: true, never its value, and leaves a Key Vault group out", async () => {
    const app = { id: 1, name: "app", type: "Vsts", variables: { KEY: { value: "leaked-if-written", isSecret: true }, PLAIN: { value: "v", isReadOnly: true } } };
    const client = fakeClient({
      // The list returns the references as null; the dump reads each group it writes by id for them.
      "GET Platform/_apis/distributedtask/variablegroups": [
        { ...app, variableGroupProjectReferences: null },
        { id: 2, name: "vault", type: "AzureKeyVault", variables: { k: { value: null, isSecret: true } }, variableGroupProjectReferences: null },
      ],
      "GET Platform/_apis/distributedtask/variablegroups/1": { ...app, variableGroupProjectReferences: [{ name: "app", projectReference: { id: "p1", name: "Platform" } }] },
    });
    const part = await variableGroupsCycle.dump!({ client, scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
    expect(part.config).toEqual({ variableGroups: { app: { variables: { KEY: { secret: true }, PLAIN: { value: "v", isReadOnly: true } } } } });
    expect(JSON.stringify(part)).not.toContain("leaked-if-written");
    expect(part.notes).toEqual([expect.stringContaining("variable group vault has type 'AzureKeyVault'")]);
  });

  it("service-connections never writes a credential, even one the API returns", async () => {
    const client = fakeClient({
      "GET Platform/_apis/serviceendpoint/endpoints": [
        {
          id: "e1",
          name: "azure",
          type: "azurerm",
          authorization: { scheme: "ServicePrincipal", parameters: { tenantid: "t", serviceprincipalkey: null, password: "leaked-if-written" } },
          serviceEndpointProjectReferences: [{ name: "azure", projectReference: { id: "p1", name: "Platform" } }, { name: "azure", projectReference: { id: "p2", name: "Data" } }],
        },
      ],
    });
    const part = await serviceConnectionsCycle.dump!({ client, scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
    expect(part.config).toEqual({
      serviceConnections: { azure: { type: "azurerm", authorization: { scheme: "ServicePrincipal", parameters: { tenantid: "t" } }, secretParameters: ["password", "serviceprincipalkey"], sharedWith: ["Data"] } },
    });
    expect(JSON.stringify(part)).not.toContain("leaked-if-written");
    expect(JSON.stringify(part)).not.toContain("e1");
  });
});
