import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../config/types.js";
import { repoPoliciesCycle as cycle } from "./repo-policies.js";
import { diffContext, fakeClient, makeBudget, projectScope } from "./_testutil.js";

// Type ids live only in tests: the cycle finds them in policy/types by display name.
const TYPES = [
  { id: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e", displayName: "Work item linking" },
  { id: "7ed39669-655c-494e-b4a0-a08b4da0fcce", displayName: "Git repository settings" },
  { id: "2e26e725-8201-4edd-8bf5-978563c34a80", displayName: "File size restriction" },
  { id: "001a79cf-fda1-4c4e-9e7c-bac40ee5ead8", displayName: "Path Length restriction" },
  { id: "db2b9b4c-180d-4529-9701-01541d19f36b", displayName: "Reserved names restriction" },
];
const T = Object.fromEntries(TYPES.map((t) => [t.displayName, t.id]));
const API = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONFIGS = "Platform/_apis/policy/configurations";

const cfg = (id: number, type: string, repositoryId: string | null, settings: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  id,
  type: { id: type, displayName: TYPES.find((t) => t.id === type)!.displayName },
  isEnabled: true,
  isBlocking: true,
  settings: { ...settings, scope: [{ repositoryId }] },
  ...extra,
});

async function plan(config: ProjectConfig, configs: unknown[] = [], owned: string[] = []) {
  const scope = projectScope("Platform", config);
  const client = fakeClient({
    "GET Platform/_apis/policy/types": TYPES,
    "GET Platform/_apis/git/repositories": [{ id: API, name: "api" }],
    [`GET ${CONFIGS}`]: configs,
  });
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  const diff = cycle.diff(desired, live, diffContext(scope, owned));
  const applyAll = async () => {
    for (const e of diff.entries) await cycle.apply({ client, scope, budget: makeBudget() }, e);
    return client.writes();
  };
  return { scope, client, ...diff, applyAll };
}

describe("repo-policies cycle", () => {
  it("is declared by repoPolicies, as policy-guardrail, deleting repo-policy", () => {
    expect(cycle.verb).toBe("policy-guardrail");
    expect(cycle.ownedTypes).toEqual(["repo-policy"]);
    expect(cycle.buildDesired(projectScope("Platform", { branchPolicies: [] }))).toBeUndefined();
  });

  it("creates each type with its settings and a scope of the repository or the project, with no refName", async () => {
    const r = await plan({
      repoPolicies: [{ type: "case-enforcement", enforceConsistentCase: true }, { type: "reserved-names", isBlocking: false }],
      repos: { api: { repoPolicies: [{ type: "maximum-file-size", maximumGitBlobSizeInBytes: 5242880, useUncompressedSize: false }, { type: "path-length", maxPathLength: 248 }] } },
    });
    expect(r.entries.map((e) => e.key)).toEqual(["*/case-enforcement", "*/reserved-names", "api/maximum-file-size", "api/path-length"]);
    const w = await r.applyAll();
    expect(w.map((c) => c.body)).toEqual([
      { isEnabled: true, isBlocking: true, type: { id: T["Git repository settings"] }, settings: { enforceConsistentCase: true, scope: [{ repositoryId: null }] } },
      { isEnabled: true, isBlocking: false, type: { id: T["Reserved names restriction"] }, settings: { scope: [{ repositoryId: null }] } },
      {
        isEnabled: true,
        isBlocking: true,
        type: { id: T["File size restriction"] },
        settings: { maximumGitBlobSizeInBytes: 5242880, useUncompressedSize: false, scope: [{ repositoryId: API }] },
      },
      { isEnabled: true, isBlocking: true, type: { id: T["Path Length restriction"] }, settings: { maxPathLength: 248, scope: [{ repositoryId: API }] } },
    ]);
  });

  it("reads settings keys without regard to case, and an update keeps the service's spelling", async () => {
    const live = [cfg(70, T["File size restriction"], API, { MaximumGitBlobSizeInBytes: 5242880, useUncompressedSize: false })];
    expect((await plan({ repos: { api: { repoPolicies: [{ type: "maximum-file-size", maximumGitBlobSizeInBytes: 5242880 }] } } }, live)).entries).toEqual([]);
    const r = await plan({ repos: { api: { repoPolicies: [{ type: "maximum-file-size", maximumGitBlobSizeInBytes: 10485760 }] } } }, live);
    expect(r.entries[0].fields).toEqual([{ field: "maximumGitBlobSizeInBytes", before: 5242880, after: 10485760 }]);
    const [w] = await r.applyAll();
    expect(w).toMatchObject({ method: "PUT", path: `${CONFIGS}/70` });
    expect((w.body as { settings: Record<string, unknown> }).settings).toEqual({ MaximumGitBlobSizeInBytes: 10485760, useUncompressedSize: false, scope: [{ repositoryId: API }] });
  });

  it("the project's policy and a repository's are separate keys", async () => {
    const live = [cfg(71, T["Path Length restriction"], null, { maxPathLength: 248 })];
    const r = await plan({ repoPolicies: [{ type: "path-length", maxPathLength: 248 }], repos: { api: { repoPolicies: [{ type: "path-length", maxPathLength: 100 }] } } }, live);
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create api/path-length"]);
  });

  it("deletes an undeclared configuration only with owned, and only where the policy declares the section", async () => {
    const live = [cfg(72, T["Reserved names restriction"], null), cfg(73, T["Reserved names restriction"], API)];
    expect((await plan({ repoPolicies: [] }, live)).entries).toEqual([]);
    const r = await plan({ repoPolicies: [] }, live, ["repo-policy"]);
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["delete */reserved-names"]);
    expect(r.managedCounts).toEqual({ "repo-policy": 1 });
    expect(await r.applyAll()).toEqual([expect.objectContaining({ method: "DELETE", path: `${CONFIGS}/72` })]);
  });

  it("branch policy configurations are not this cycle's", async () => {
    const live = [cfg(74, T["Work item linking"], null)];
    expect((await plan({ repoPolicies: [] }, live, ["repo-policy", "branch-policy"])).entries).toEqual([]);
  });
});
