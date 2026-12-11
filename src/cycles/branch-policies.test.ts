import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../config/types.js";
import { entryLines, formatPlanLine } from "../reconcile/plan.js";
import { branchPoliciesCycle as cycle } from "./branch-policies.js";
import { repoPoliciesCycle } from "./repo-policies.js";
import { diffContext, fakeClient, makeBudget, projectScope, type FakeAnswer, type FakeCall } from "./_testutil.js";

// Type ids live only in tests: the cycle finds them in policy/types by display name.
const TYPES = [
  { id: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", displayName: "Minimum number of reviewers" },
  { id: "0609b952-1397-4640-95ec-e00a01b2c241", displayName: "Build" },
  { id: "fd2167ab-b0be-447a-8ec8-39368250530e", displayName: "Required reviewers" },
  { id: "c6a1889d-b943-4856-b76f-9e46bb6b0df2", displayName: "Comment requirements" },
  { id: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e", displayName: "Work item linking" },
  { id: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab", displayName: "Require a merge strategy" },
  { id: "cbdc66da-9728-4af8-aada-9a5a32e4a226", displayName: "Status" },
  { id: "7ed39669-655c-494e-b4a0-a08b4da0fcce", displayName: "Git repository settings" },
  { id: "2e26e725-8201-4edd-8bf5-978563c34a80", displayName: "File size restriction" },
  { id: "001a79cf-fda1-4c4e-9e7c-bac40ee5ead8", displayName: "Path Length restriction" },
  { id: "db2b9b4c-180d-4529-9701-01541d19f36b", displayName: "Reserved names restriction" },
];
const T = Object.fromEntries(TYPES.map((t) => [t.displayName, t.id]));
const MIN = T["Minimum number of reviewers"];
const BUILD = T.Build;
const REQ = T["Required reviewers"];
const STATUS = T.Status;
const MERGE = T["Require a merge strategy"];

const API = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WEB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const TEAM = "33333333-3333-4333-8333-333333333333";

const CONFIGS = "Platform/_apis/policy/configurations";

type Cfg = {
  id: number;
  type: string;
  scope: Record<string, unknown>[] | Record<string, unknown>;
  settings?: Record<string, unknown>;
  isEnabled?: boolean;
  isBlocking?: boolean;
  isDeleted?: boolean;
  isEnterpriseManaged?: boolean;
};
const cfg = (c: Cfg) => ({
  id: c.id,
  type: { id: c.type, displayName: TYPES.find((t) => t.id === c.type)!.displayName },
  isEnabled: c.isEnabled ?? true,
  isBlocking: c.isBlocking ?? true,
  isDeleted: c.isDeleted ?? false,
  isEnterpriseManaged: c.isEnterpriseManaged,
  settings: { ...(c.settings ?? {}), scope: Array.isArray(c.scope) ? c.scope : [c.scope] },
});
const onMain = (repositoryId: string | null = null) => ({ repositoryId, refName: "refs/heads/main", matchKind: "Exact" });

const IDENTITIES = [
  { id: ALICE, providerDisplayName: "Alice Smith", properties: { Account: { $value: "alice@example.com" }, Mail: { $value: "alice@example.com" } } },
  { id: BOB, providerDisplayName: "Bob Jones", properties: { Account: { $value: "bob@example.com" } } },
  { id: TEAM, providerDisplayName: "[Platform]\\Platform Team", isContainer: true, properties: { Account: { $value: "Platform Team" } } },
];
function identities(call: FakeCall) {
  const q = call.query ?? {};
  if (typeof q.identityIds === "string") return { value: IDENTITIES.filter((i) => (q.identityIds as string).split(",").includes(i.id)) };
  const v = String(q.filterValue ?? "").toLowerCase();
  return {
    value: IDENTITIES.filter((i) =>
      [i.providerDisplayName, i.properties.Account.$value, (i.properties as Record<string, { $value: string }>).Mail?.$value].some((n) => n?.toLowerCase().includes(v)),
    ),
  };
}

function routes(configs: unknown[], extra: Record<string, FakeAnswer> = {}): Record<string, FakeAnswer> {
  return {
    "GET Platform/_apis/policy/types": TYPES,
    "GET Platform/_apis/git/repositories": [
      { id: API, name: "api" },
      { id: WEB, name: "web" },
    ],
    [`GET ${CONFIGS}`]: configs,
    "GET Platform/_apis/build/definitions": [
      { id: 5, name: "api-ci", path: "\\" },
      { id: 6, name: "api-lint", path: "\\" },
      { id: 7, name: "dup", path: "\\a" },
      { id: 8, name: "dup", path: "\\b" },
    ],
    "GET _apis/identities": identities,
    ...extra,
  };
}

async function plan(config: ProjectConfig, configs: unknown[] = [], owned: string[] = [], extra: Record<string, FakeAnswer> = {}) {
  const scope = projectScope("Platform", config);
  const client = fakeClient(routes(configs, extra));
  const desired = cycle.buildDesired(scope)!;
  const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  const diff = cycle.diff(desired, live, diffContext(scope, owned));
  const lines = diff.entries.flatMap((e) => entryLines(scope.id, cycle.name, e, (f) => cycle.fieldPath(scope, e, f), undefined)).map(formatPlanLine);
  return { scope, client, ...diff, lines };
}

async function applyAll(r: Awaited<ReturnType<typeof plan>>) {
  for (const e of r.entries) await cycle.apply({ client: r.client, scope: r.scope, budget: makeBudget() }, e);
  return r.client.writes();
}

describe("branch-policies cycle", () => {
  it("is declared by branchPolicies on the project or a repository, as policy-guardrail, deleting branch-policy", () => {
    expect(cycle.verb).toBe("policy-guardrail");
    expect(cycle.ownedTypes).toEqual(["branch-policy"]);
    expect(cycle.buildDesired(projectScope("Platform", {}))).toBeUndefined();
    expect(cycle.buildDesired(projectScope("Platform", { repos: { api: {} } }))).toBeUndefined();
    const d = cycle.buildDesired(projectScope("Platform", { repos: { api: { branchPolicies: [{ type: "work-item-linking", refName: "main" }] } } }))!;
    expect(d.items.map((i) => i.key)).toEqual(["api/work-item-linking:refs/heads/main"]);
    expect(d.projectWide).toBe(false);
  });

  describe("read and write shape of each type", () => {
    it("minimum-reviewers: creates with lower-case matchKind and the project scope", async () => {
      const r = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 2, creatorVoteCounts: false, resetOnSourcePush: true }] });
      expect(r.lines).toContain("project:acme/Platform branch-policies: create branch-policy */minimum-reviewers:refs/heads/main minimumApproverCount: 2");
      const [w] = await applyAll(r);
      expect(w).toMatchObject({ method: "POST", path: CONFIGS });
      expect(w.body).toEqual({
        isEnabled: true,
        isBlocking: true,
        type: { id: MIN },
        settings: { minimumApproverCount: 2, creatorVoteCounts: false, resetOnSourcePush: true, scope: [{ repositoryId: null, refName: "refs/heads/main", matchKind: "exact" }] },
      });
    });

    it("build-validation: the pipeline by name is sent as its definition id, path filters in order", async () => {
      const r = await plan({
        repos: { api: { branchPolicies: [{ type: "build-validation", refName: "main", pipeline: "API-CI", displayName: "CI", validDuration: 720, pathFilters: ["/src/*", "!/src/gen/*"], isBlocking: false }] } },
      });
      const [w] = await applyAll(r);
      expect(w.body).toEqual({
        isEnabled: true,
        isBlocking: false,
        type: { id: BUILD },
        settings: {
          buildDefinitionId: 5,
          displayName: "CI",
          validDuration: 720,
          filenamePatterns: ["/src/*", "!/src/gen/*"],
          scope: [{ repositoryId: API, refName: "refs/heads/main", matchKind: "exact" }],
        },
      });
    });

    it("required-reviewers: reviewers by name are sent as identity ids; message is an ordinary field", async () => {
      const r = await plan({ branchPolicies: [{ type: "required-reviewers", refName: "release", matchKind: "prefix", reviewers: ["alice@example.com", "Platform Team"], message: "Platform owns this" }] });
      const [w] = await applyAll(r);
      expect(w.body).toMatchObject({
        type: { id: REQ },
        settings: { requiredReviewerIds: [ALICE, TEAM], message: "Platform owns this", scope: [{ repositoryId: null, refName: "refs/heads/release", matchKind: "prefix" }] },
      });
    });

    it("comment-resolution and work-item-linking carry only the scope; defaultBranch has no repository and refName null", async () => {
      const r = await plan({ branchPolicies: [{ type: "comment-resolution", matchKind: "defaultBranch", isBlocking: false }, { type: "work-item-linking", refName: "main" }] });
      const w = await applyAll(r);
      expect(w[0].body).toEqual({ isEnabled: true, isBlocking: false, type: { id: T["Comment requirements"] }, settings: { scope: [{ repositoryId: null, refName: null, matchKind: "defaultBranch" }] } });
      expect(w[1].body).toMatchObject({ type: { id: T["Work item linking"] }, settings: { scope: [{ repositoryId: null, refName: "refs/heads/main", matchKind: "exact" }] } });
      expect(r.entries.map((e) => e.key)).toEqual(["*/comment-resolution:<default>", "*/work-item-linking:refs/heads/main"]);
    });

    it("merge-strategy and status-check", async () => {
      const r = await plan({
        repos: {
          web: {
            branchPolicies: [
              { type: "merge-strategy", refName: "main", allowSquash: true, allowRebase: false },
              { type: "status-check", refName: "main", statusGenre: "security", statusName: "scan", invalidateOnSourceUpdate: true },
            ],
          },
        },
      });
      const w = await applyAll(r);
      expect(w[0].body).toMatchObject({ type: { id: MERGE }, settings: { allowSquash: true, allowRebase: false, scope: [{ repositoryId: WEB, refName: "refs/heads/main", matchKind: "exact" }] } });
      expect(w[1].body).toMatchObject({ type: { id: STATUS }, settings: { statusGenre: "security", statusName: "scan", invalidateOnSourceUpdate: true } });
      expect(r.entries.map((e) => e.key)).toEqual(["web/merge-strategy:refs/heads/main", "web/status-check:refs/heads/main:security/scan"]);
    });

    it("an update PUTs the whole configuration, the live settings kept, the changed field set", async () => {
      const live = [cfg({ id: 18, type: MIN, scope: onMain(), settings: { minimumApproverCount: 1, creatorVoteCounts: false, allowDownvotes: true } })];
      const r = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 2 }] }, live);
      expect(r.lines).toEqual(["project:acme/Platform branch-policies: update branch-policy */minimum-reviewers:refs/heads/main minimumApproverCount: 1 -> 2"]);
      const [w] = await applyAll(r);
      expect(w).toMatchObject({ method: "PUT", path: `${CONFIGS}/18` });
      expect(w.body).toEqual({
        isEnabled: true,
        isBlocking: true,
        type: { id: MIN },
        settings: { minimumApproverCount: 2, creatorVoteCounts: false, allowDownvotes: true, scope: [onMain()] },
      });
    });

    it("a default-branch configuration read back as DefaultBranch with refName null matches, and its update sends refName null", async () => {
      const dflt = { refName: null, matchKind: "DefaultBranch", repositoryId: null };
      const same = await plan({ branchPolicies: [{ type: "minimum-reviewers", matchKind: "defaultBranch", minimumApproverCount: 1 }] }, [cfg({ id: 21, type: MIN, scope: dflt, settings: { minimumApproverCount: 1 } })]);
      expect(same.entries).toEqual([]);
      const r = await plan(
        { branchPolicies: [{ type: "minimum-reviewers", matchKind: "defaultBranch", minimumApproverCount: 2 }] },
        [cfg({ id: 22, type: MIN, scope: { repositoryId: null, matchKind: "DefaultBranch" }, settings: { minimumApproverCount: 1 } })],
      );
      expect(r.lines).toEqual(["project:acme/Platform branch-policies: update branch-policy */minimum-reviewers:<default> minimumApproverCount: 1 -> 2"]);
      const [w] = await applyAll(r);
      expect((w.body as { settings: { scope: unknown[] } }).settings.scope).toEqual([{ repositoryId: null, matchKind: "DefaultBranch", refName: null }]);
    });

    it("a delete is by id, and only with owned", async () => {
      const live = [cfg({ id: 19, type: T["Work item linking"], scope: onMain() })];
      expect((await plan({ branchPolicies: [] }, live)).entries).toEqual([]);
      const r = await plan({ branchPolicies: [] }, live, ["branch-policy"]);
      expect(r.lines).toEqual(["project:acme/Platform branch-policies: delete branch-policy */work-item-linking:refs/heads/main"]);
      expect(r.managedCounts).toEqual({ "branch-policy": 1 });
      expect(await applyAll(r)).toEqual([expect.objectContaining({ method: "DELETE", path: `${CONFIGS}/19` })]);
    });
  });

  it("matchKind returned as Exact matches one declared as exact, and refName is compared with its case", async () => {
    const live = [cfg({ id: 18, type: MIN, scope: onMain(), settings: { minimumApproverCount: 2 } })];
    expect((await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", matchKind: "exact", minimumApproverCount: 2 }] }, live)).entries).toEqual([]);
    const upper = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "Main", minimumApproverCount: 2 }] }, live, ["branch-policy"]);
    expect(upper.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create */minimum-reviewers:refs/heads/Main", "delete */minimum-reviewers:refs/heads/main"]);
  });

  it("isEnabled and isBlocking are compared only when declared", async () => {
    const live = [cfg({ id: 18, type: MIN, scope: onMain(), isEnabled: false, isBlocking: false })];
    expect((await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main" }] }, live)).entries).toEqual([]);
    const r = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", isBlocking: true }] }, live);
    expect(r.entries[0].fields).toEqual([{ field: "isBlocking", before: false, after: true }]);
  });

  it("a project-level entry and a repository-level one are separate configurations; the project one is not expanded per repository", async () => {
    const live = [cfg({ id: 18, type: MIN, scope: onMain(), settings: { minimumApproverCount: 1 } })];
    const r = await plan(
      { branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 1 }], repos: { api: { branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 3 }] } } },
      live,
    );
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create api/minimum-reviewers:refs/heads/main"]);
    const w = await applyAll(r);
    expect(w).toHaveLength(1);
    expect((w[0].body as { settings: { scope: unknown } }).settings.scope).toEqual([{ repositoryId: API, refName: "refs/heads/main", matchKind: "exact" }]);
  });

  it("two build validation policies with different pipelines reconcile separately: changing one sends nothing to the other", async () => {
    const live = [
      cfg({ id: 30, type: BUILD, scope: onMain(API), settings: { buildDefinitionId: 5, displayName: "CI" } }),
      cfg({ id: 31, type: BUILD, scope: onMain(API), settings: { buildDefinitionId: 6, displayName: "Lint" } }),
    ];
    const policy = (lint: string): ProjectConfig => ({
      repos: {
        api: {
          branchPolicies: [
            { type: "build-validation", refName: "main", pipeline: "api-ci", displayName: "CI" },
            { type: "build-validation", refName: "main", pipeline: "api-lint", displayName: lint },
          ],
        },
      },
    });
    expect((await plan(policy("Lint"), live)).entries).toEqual([]);
    const r = await plan(policy("Lint checks"), live);
    expect(r.entries.map((e) => e.key)).toEqual(["api/build-validation:refs/heads/main:api-lint"]);
    const w = await applyAll(r);
    expect(w.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${CONFIGS}/31`]);
  });

  it("two required-reviewers policies with different path filters or reviewers reconcile separately", async () => {
    const live = [
      cfg({ id: 40, type: REQ, scope: onMain(), settings: { requiredReviewerIds: [ALICE], filenamePatterns: ["/src/*"], minimumApproverCount: 1 } }),
      cfg({ id: 41, type: REQ, scope: onMain(), settings: { requiredReviewerIds: [BOB], filenamePatterns: ["/docs/*"], minimumApproverCount: 1 } }),
      cfg({ id: 42, type: REQ, scope: onMain(), settings: { requiredReviewerIds: [TEAM], filenamePatterns: ["/docs/*"], minimumApproverCount: 1 } }),
    ];
    const policy = (count: number): ProjectConfig => ({
      branchPolicies: [
        { type: "required-reviewers", refName: "main", reviewers: ["Alice Smith"], pathFilters: ["/src/*"], minimumApproverCount: 1 },
        { type: "required-reviewers", refName: "main", reviewers: ["bob@example.com"], pathFilters: ["/docs/*"], minimumApproverCount: count },
        { type: "required-reviewers", refName: "main", reviewers: ["Platform Team"], pathFilters: ["/docs/*"], minimumApproverCount: 1 },
      ],
    });
    expect((await plan(policy(1), live)).entries).toEqual([]);
    const r = await plan(policy(2), live);
    expect(r.entries.map((e) => e.key)).toEqual(["*/required-reviewers:refs/heads/main:paths=/docs/*:reviewers=bob@example.com"]);
    expect(r.warnings).toEqual([expect.stringContaining("matched to its live configuration on its path filters and reviewers")]);
    expect((await applyAll(r)).map((c) => `${c.method} ${c.path}`)).toEqual([`PUT ${CONFIGS}/41`]);
  });

  it("the only reviewer policy on a branch is updated when its reviewers change, shown by name", async () => {
    const live = [cfg({ id: 40, type: REQ, scope: onMain(), settings: { requiredReviewerIds: [ALICE, BOB] } })];
    const r = await plan({ branchPolicies: [{ type: "required-reviewers", refName: "main", reviewers: ["Alice Smith"] }] }, live);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ kind: "update", fields: [{ field: "reviewers", before: ["Alice Smith", "Bob Jones"], after: ["Alice Smith"] }] });
    expect(r.lines.join("\n")).not.toContain(ALICE);
    const [w] = await applyAll(r);
    expect((w.body as { settings: Record<string, unknown> }).settings.requiredReviewerIds).toEqual([ALICE]);
  });

  it("changing paths inside a group of several is a create, and without owned the plan says the old one stays", async () => {
    const live = [
      cfg({ id: 30, type: BUILD, scope: onMain(API), settings: { buildDefinitionId: 5, filenamePatterns: ["/a/*"] } }),
      cfg({ id: 31, type: BUILD, scope: onMain(API), settings: { buildDefinitionId: 5, filenamePatterns: ["/b/*"] } }),
    ];
    const policy: ProjectConfig = {
      repos: {
        api: {
          branchPolicies: [
            { type: "build-validation", refName: "main", pipeline: "api-ci", pathFilters: ["/a/*"] },
            { type: "build-validation", refName: "main", pipeline: "api-ci", pathFilters: ["/c/*"] },
          ],
        },
      },
    };
    const r = await plan(policy, live);
    expect(r.entries.map((e) => `${e.kind} ${e.key}`)).toEqual(["create api/build-validation:refs/heads/main:api-ci:paths=/c/*"]);
    expect((r.warnings ?? []).join("\n")).toMatch(/without branch-policy in owned, it stays and keeps enforcing/);
    const owned = await plan(policy, live, ["branch-policy"]);
    expect(owned.entries.map((e) => `${e.kind} ${e.key}`)).toEqual([
      "create api/build-validation:refs/heads/main:api-ci:paths=/c/*",
      "delete api/build-validation:refs/heads/main:api-ci:paths=/b/*",
    ]);
  });

  it("two live configurations with the same key are an ambiguity, and neither is written", async () => {
    const live = [
      cfg({ id: 50, type: MIN, scope: onMain(), settings: { minimumApproverCount: 1 } }),
      cfg({ id: 51, type: MIN, scope: onMain(), settings: { minimumApproverCount: 3 } }),
    ];
    const r = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 2 }] }, live, ["branch-policy"]);
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual([expect.stringMatching(/minimum-reviewers:refs\/heads\/main: 2 live configurations \(ids 50, 51\) have this key, which is ambiguous, so neither is written/)]);
  });

  it("a configuration with more than one scope entry is reported by id and never matched, written or deleted, even when owned", async () => {
    const live = [cfg({ id: 17, type: REQ, scope: [onMain(), { repositoryId: null, refName: "refs/heads/releases/", matchKind: "Prefix" }], settings: { requiredReviewerIds: [ALICE] } })];
    const r = await plan({ branchPolicies: [] }, live, ["branch-policy"]);
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining("policy configuration 17 (Required reviewers) has 2 scope entries")]);
    expect(r.managedCounts).toEqual({ "branch-policy": 0 });
  });

  it("isDeleted is ignored; isEnterpriseManaged is matched, never written or deleted, and the plan says why", async () => {
    const deleted = [cfg({ id: 60, type: MIN, scope: onMain(), isDeleted: true, settings: { minimumApproverCount: 9 } })];
    expect((await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main" }] }, deleted)).entries.map((e) => e.kind)).toEqual(["create"]);
    expect((await plan({ branchPolicies: [] }, deleted, ["branch-policy"])).entries).toEqual([]);

    const managed = [cfg({ id: 61, type: MIN, scope: onMain(), isEnterpriseManaged: true, settings: { minimumApproverCount: 1 } })];
    const r = await plan({ branchPolicies: [{ type: "minimum-reviewers", refName: "main", minimumApproverCount: 2 }] }, managed);
    expect(r.entries).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining("*/minimum-reviewers:refs/heads/main is enterprise managed, so the warden does not change it; minimumApproverCount differ")]);
    expect((await plan({ branchPolicies: [] }, managed, ["branch-policy"])).entries).toEqual([]);
  });

  it("a type the organization's policy/types does not list is an error naming it; the other configurations still reconcile", async () => {
    const r = await plan(
      { branchPolicies: [{ type: "status-check", refName: "main", statusName: "scan" }, { type: "work-item-linking", refName: "main" }] },
      [],
      [],
      { "GET Platform/_apis/policy/types": TYPES.filter((t) => t.displayName !== "Status") },
    );
    expect(r.errors).toEqual([expect.stringMatching(/branch-policy \*\/status-check:refs\/heads\/main:\/scan: the organization's policy\/types lists no type for status-check/)]);
    expect(r.entries.map((e) => e.key)).toEqual(["*/work-item-linking:refs/heads/main"]);
  });

  it("an unresolvable pipeline or reviewer is an error naming it, and blocks deletes of its type in its list", async () => {
    const live = [cfg({ id: 30, type: BUILD, scope: onMain(API), settings: { buildDefinitionId: 5 } })];
    const r = await plan({ repos: { api: { branchPolicies: [{ type: "build-validation", refName: "main", pipeline: "ghost" }] } } }, live, ["branch-policy"]);
    expect(r.errors).toEqual([expect.stringContaining("pipeline 'ghost' was not found in project 'Platform'")]);
    expect(r.entries).toEqual([]);
    const dup = await plan({ repos: { api: { branchPolicies: [{ type: "build-validation", refName: "main", pipeline: "dup" }] } } });
    expect(dup.errors).toEqual([expect.stringContaining("names 2 pipelines")]);
    expect((await plan({ repos: { api: { branchPolicies: [{ type: "build-validation", refName: "main", pipeline: "\\b\\dup" }] } } })).errors).toEqual([]);
    const who = await plan({ branchPolicies: [{ type: "required-reviewers", refName: "main", reviewers: ["nobody"] }] });
    expect(who.errors).toEqual([expect.stringContaining("reviewer 'nobody' matches no user or group")]);
  });

  it("reads policy/types once per project per run, for both cycles", async () => {
    const scope = projectScope("Platform", { branchPolicies: [{ type: "work-item-linking", refName: "main" }], repoPolicies: [{ type: "reserved-names" }] });
    const client = fakeClient(routes([]));
    const budget = makeBudget();
    await cycle.fetchLive({ client, scope, budget }, cycle.buildDesired(scope)!);
    await repoPoliciesCycle.fetchLive({ client, scope, budget }, repoPoliciesCycle.buildDesired(scope)!);
    expect(client.calls.filter((c) => c.path.endsWith("policy/types"))).toHaveLength(1);
  });

  it("fieldPath gives the policy path of the entry", async () => {
    const scope = projectScope("Platform", { repos: { api: { branchPolicies: [{ type: "work-item-linking", refName: "dev" }, { type: "minimum-reviewers", refName: "main" }] } } });
    const e = { kind: "update", resourceType: "branch-policy", key: "api/minimum-reviewers:refs/heads/main" } as never;
    expect(cycle.fieldPath(scope, e, "minimumApproverCount")).toBe("orgs.acme.projects.Platform.repos.api.branchPolicies[1].minimumApproverCount");
  });
});
