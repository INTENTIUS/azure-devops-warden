/**
 * `reconcile --plan-json`: the part a run writes reads back through chant's
 * `readChangeSetPartFile`, names the member, carries the cycle's verb and
 * puts every entry on a graph node id.
 */

import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { composeChangeSet, readChangeSetPartFile, reconcilePlanPart } from "@intentius/chant/change-set";
import type { ChangeSet } from "@intentius/chant/reconcile";
import { fakeClient, fakeGroupsCycle, fakeSettingsCycle } from "../cycles/_testutil.js";
import { planAddress } from "../graph/ids.js";
import { readGovernance } from "../graph/reader.js";
import type { GovernanceConfig } from "../config/types.js";
import { runReconcile } from "./runner.js";
import { addressChangeSets, defaultMemberName, planPart, PLAN_PART_LEXICON } from "./plan-part.js";

const config: GovernanceConfig = {
  orgs: {
    acme: {
      owned: ["variable-group"],
      projects: {
        Platform: {
          pipelineSettings: { enforceJobAuthScope: true },
          variableGroups: { build: {} },
        },
      },
    },
  },
};

const client = () =>
  fakeClient({
    "GET Platform/_apis/build/generalsettings": { enforceJobAuthScope: false },
    "GET Platform/_apis/distributedtask/variablegroups": [{ id: 7, name: "old" }],
  });

/** What the CLI writes: the part as JSON text, parsed back. */
const roundTrip = (part: unknown): unknown => JSON.parse(`${JSON.stringify(part, null, 2)}\n`);

describe("planPart", () => {
  it("writes a part readChangeSetPartFile accepts, naming the member, the lexicon and each cycle's verb", async () => {
    const result = await runReconcile({ config, client: client(), cycles: [fakeSettingsCycle, fakeGroupsCycle], mode: "dry-run" });
    const part = readChangeSetPartFile(
      roundTrip(planPart({ member: "governance", changeSets: result.changeSets, errored: result.errored, deferred: result.deferred })),
      "warden",
      "governance",
      PLAN_PART_LEXICON,
    );
    expect(part.member).toMatchObject({ member: "governance", lexicon: "azure-devops", planner: "warden", status: "planned", holes: [] });
    expect(part.member.planDigest).toMatch(/\S/);
    const rows = part.entries.map((e) => [e.action, e.address, e.scope, e.lexicon, e.member]);
    expect(rows).toEqual(
      expect.arrayContaining([
        ["update", "project/acme/Platform#fake-settings[Platform]", "project:acme/Platform", "azure-devops", "governance"],
        ["create", "project/acme/Platform#variable-group[build]", "project:acme/Platform", "azure-devops", "governance"],
        ["delete", "project/acme/Platform#variable-group[old]", "project:acme/Platform", "azure-devops", "governance"],
      ]),
    );
    expect(part.entries).toHaveLength(3);
    // chant's part has no field for the verb; the change sets the part is built from carry it.
    const verbs = result.changeSets.flatMap((cs) => cs.entries.map((e) => [e.resourceType, e.verb]));
    expect(verbs).toEqual(expect.arrayContaining([["fake-settings", "policy-guardrail"], ["variable-group", "secret-material"]]));
    expect(result.changeSets.every((cs) => cs.entries.every((e) => e.verb !== undefined))).toBe(true);
    expect(composeChangeSet([part]).summary.byMember.governance).toMatchObject({ create: 1, update: 1, delete: 1 });

    // Composed beside another member's plan, both members show.
    const other = reconcilePlanPart({
      member: "github-side",
      lexicon: "github",
      plan: { org: "acme", entries: [{ kind: "create", resourceType: "repo", key: "api", after: { name: "api" } }] },
    });
    const both = composeChangeSet([part, other]);
    expect(Object.keys(both.summary.byMember).sort()).toEqual(["github-side", "governance"]);
  });

  it("is deterministic: the same plan gives the same digest", async () => {
    const a = await runReconcile({ config, client: client(), cycles: [fakeGroupsCycle], mode: "dry-run" });
    const b = await runReconcile({ config, client: client(), cycles: [fakeGroupsCycle], mode: "dry-run" });
    expect(planPart({ member: "m", changeSets: a.changeSets }).member.planDigest).toBe(planPart({ member: "m", changeSets: b.changeSets }).member.planDigest);
  });

  it("marks the member failed, with no digest, when a cycle errored, and keeps what the others planned", async () => {
    const broken: typeof fakeGroupsCycle = {
      ...fakeGroupsCycle,
      name: "broken",
      fetchLive: async () => {
        throw new Error("GET returned 500");
      },
    };
    const result = await runReconcile({ config, client: client(), cycles: [fakeSettingsCycle, broken], mode: "dry-run" });
    expect(result.errored).toHaveLength(1);
    const part = readChangeSetPartFile(
      roundTrip(planPart({ member: "governance", changeSets: result.changeSets, errored: result.errored, deferred: result.deferred })),
      "warden",
      "governance",
    );
    expect(part.member.status).toBe("failed");
    expect(part.member.planDigest).toBeNull();
    expect(part.member.error).toMatch(/broken @ project:acme\/Platform errored in fetchLive/);
    expect(part.entries).toHaveLength(1);
  });

  it("holds no secret value: an entry's text carries none of the values it changes", () => {
    const changeSets: ChangeSet[] = [
      {
        org: "project:acme/Platform",
        entries: [
          { kind: "update", resourceType: "variable-group", key: "build", before: { secret: "OLD-SECRET-VALUE" }, after: { secret: "NEW-SECRET-VALUE" }, fields: [{ field: "secret", before: "OLD-SECRET-VALUE", after: "NEW-SECRET-VALUE" }] },
        ],
      },
    ];
    const text = JSON.stringify(planPart({ member: "m", changeSets }));
    expect(text).not.toContain("SECRET-VALUE");
    const part = planPart({ member: "m", changeSets });
    expect(part.entries[0].attributes).toEqual([{ path: "secret", sensitive: true }]);
  });

  it("holds no value of a secret-named field on a type that is not sensitive", () => {
    const changeSets: ChangeSet[] = [
      { org: "project:acme/Platform", entries: [{ kind: "create", resourceType: "hook", key: "h", after: { url: "https://x", password: "HUNTER2" } }] },
    ];
    const part = planPart({ member: "m", changeSets });
    expect(JSON.stringify(part)).not.toContain("HUNTER2");
    expect(part.entries[0].attributes).toEqual(expect.arrayContaining([{ path: "url", after: "https://x" }, { path: "password", sensitive: true }]));
  });
});

describe("planAddress", () => {
  it("is the node id for a node's own change and `<node id>#<type>[<key>]` for one inside it", () => {
    expect(planAddress("org:acme", { resourceType: "project", key: "Platform" })).toBe("project/acme/Platform");
    expect(planAddress("org:acme", { resourceType: "agent-pool", key: "Hosted" })).toBe("org/acme#agent-pool[Hosted]");
    expect(planAddress("project:acme/Platform", { resourceType: "repo", key: "api" })).toBe("repo/acme/Platform/api");
    expect(planAddress("project:acme/Platform", { resourceType: "branch-policy", key: "api/minimum-reviewers:refs/heads/main" })).toBe("policy/acme/Platform/api/minimum-reviewers:refs/heads/main");
    expect(planAddress("project:acme/Platform", { resourceType: "repo-policy", key: "*/case-enforcement" })).toBe("policy/acme/Platform/*/case-enforcement");
    expect(planAddress("project:acme/Platform", { resourceType: "service-connection", key: "azure-prod" })).toBe("connection/acme/Platform/azure-prod");
    expect(planAddress("project:acme/Platform", { resourceType: "environment", key: "prod" })).toBe("environment/acme/Platform/prod");
    expect(planAddress("project:acme/Platform", { resourceType: "environment-check", key: "prod/approval" })).toBe("environment/acme/Platform/prod#environment-check[prod/approval]");
    expect(planAddress("project:acme/Platform", { resourceType: "variable-group", key: "build" })).toBe("project/acme/Platform#variable-group[build]");
  });

  it("keeps two projects' same-named repositories apart", () => {
    const a = planAddress("project:acme/One", { resourceType: "repo", key: "api" });
    const b = planAddress("project:acme/Two", { resourceType: "repo", key: "api" });
    expect(a).not.toBe(b);
  });

  it("addresses every entry of a change set", () => {
    const cs: ChangeSet = { org: "project:acme/Platform", entries: [{ kind: "create", resourceType: "repo", key: "api", after: {} }] };
    expect(addressChangeSets([cs])[0].entries[0].address).toBe("repo/acme/Platform/api");
  });
});

describe("defaultMemberName", () => {
  it("is the name of the policy file's directory", () => {
    expect(defaultMemberName("members/governance/governance.yml")).toBe("governance");
    expect(defaultMemberName(join(process.cwd(), "governance.ts"))).toBe(process.cwd().split("/").pop());
  });
  it("is undefined for a policy at the filesystem root", () => {
    expect(defaultMemberName("/governance.yml")).toBeUndefined();
  });
});


describe("planPart on the graph", () => {
  const policy = {
    orgs: {
      acme: {
        projects: {
          One: { repos: { api: { branchPolicies: [{ type: "required-reviewers", refName: "main", reviewers: ["alice"] }], repoPolicies: [{ type: "path-length" }] } }, environments: { prod: {} }, serviceConnections: { azure: {} } },
          Two: { repos: { api: {} } },
        },
      },
    },
  };

  it("puts every address on a node of the same policy's graph IR, and two projects' repositories on different nodes", () => {
    const ids = new Set(readGovernance(policy).nodes.map((n) => n.id));
    const cs = (scope: string, entries: ChangeSet["entries"]): ChangeSet => ({ org: scope, entries });
    const sets: ChangeSet[] = [
      cs("org:acme", [{ kind: "create", resourceType: "project", key: "One", after: {} }, { kind: "update", resourceType: "agent-pool", key: "Hosted", fields: [{ field: "autoProvision", before: false, after: true }] }]),
      cs("project:acme/One", [
        { kind: "update", resourceType: "repo", key: "api", fields: [{ field: "defaultBranch", before: "a", after: "b" }] },
        { kind: "create", resourceType: "branch-policy", key: "api/required-reviewers:refs/heads/main", after: {} },
        { kind: "create", resourceType: "repo-policy", key: "api/path-length", after: {} },
        { kind: "create", resourceType: "service-connection", key: "azure", after: {} },
        { kind: "create", resourceType: "environment", key: "prod", after: {} },
        { kind: "create", resourceType: "variable-group", key: "build", after: {} },
      ]),
      cs("project:acme/Two", [{ kind: "update", resourceType: "repo", key: "api", fields: [{ field: "defaultBranch", before: "a", after: "b" }] }]),
    ];
    const addresses = planPart({ member: "m", changeSets: sets }).entries.map((e) => e.address);
    expect(new Set(addresses).size).toBe(addresses.length);
    for (const a of addresses) expect(ids.has(a.split("#")[0]), a).toBe(true);
  });
});
