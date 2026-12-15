import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadGovernanceConfig } from "./load.js";
import { PolicyValidationError } from "./errors.js";
import { policyIssues } from "./validate.js";

const policy = (project: Record<string, unknown>) => ({ orgs: { acme: { projects: { Platform: project } } } });
const at = "orgs.acme.projects.Platform";

describe("repos initialize at load", () => {
  it("needs defaultBranch", () => {
    expect(policyIssues(policy({ repos: { docs: { initialize: true } } }))).toEqual([
      expect.objectContaining({ path: `${at}.repos.docs.initialize`, message: expect.stringContaining("also declares defaultBranch") }),
    ]);
    expect(policyIssues(policy({ repos: { docs: { initialize: true, defaultBranch: "main" }, other: { initialize: false } } }))).toEqual([]);
  });
});

describe("branchPolicies and repoPolicies at load", () => {
  it("two declared entries with the same key exit 2 at load, naming both", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adw-policy-check-"));
    const file = join(dir, "governance.yml");
    writeFileSync(
      file,
      `orgs:
  acme:
    projects:
      Platform:
        repos:
          api:
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: CI }
              - { type: build-validation, refName: main, pipeline: ci }
`,
    );
    const err = await loadGovernanceConfig(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyValidationError);
    expect((err as PolicyValidationError).exitCode).toBe(2);
    expect((err as Error).message).toContain(`${at}.repos.api.branchPolicies[1]: has the same key as ${at}.repos.api.branchPolicies[0] (build-validation:refs/heads/main:ci)`);
  });

  it("entries that differ in path filters or reviewers are not duplicates; the same reviewers in another order are", () => {
    const rr = (reviewers: string[], pathFilters?: string[]) => ({ type: "required-reviewers", refName: "main", reviewers, ...(pathFilters ? { pathFilters } : {}) });
    expect(policyIssues(policy({ branchPolicies: [rr(["a"]), rr(["b"]), rr(["a"], ["/x/*"])] }))).toEqual([]);
    expect(policyIssues(policy({ branchPolicies: [rr(["a", "B"]), rr(["b", "A"])] }))).toEqual([
      expect.objectContaining({ path: `${at}.branchPolicies[1]`, message: expect.stringContaining(`${at}.branchPolicies[0]`) }),
    ]);
    expect(policyIssues(policy({ repoPolicies: [{ type: "path-length" }, { type: "path-length", maxPathLength: 9 }] }))).toEqual([
      expect.objectContaining({ path: `${at}.repoPolicies[1]` }),
    ]);
  });

  it("an entry names its type, carries only its type's fields and the parts of its key", () => {
    const issues = policyIssues(
      policy({
        branchPolicies: [
          { refName: "main" },
          { type: "minimum-reviewers", refName: "main", pipeline: "ci" },
          { type: "work-item-linking" },
          { type: "work-item-linking", matchKind: "defaultBranch", refName: "main" },
          { type: "build-validation", refName: "main" },
        ],
        repos: { api: { branchPolicies: [{ type: "comment-resolution", matchKind: "defaultBranch" }] } },
      }),
    );
    expect(issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      `${at}.branchPolicies[0].type: required: every policy entry names its type`,
      `${at}.branchPolicies[1].pipeline: does not apply to a minimum-reviewers policy`,
      `${at}.branchPolicies[2].refName: required for matchKind exact`,
      `${at}.branchPolicies[3].refName: a defaultBranch policy names no refName`,
      `${at}.branchPolicies[4].pipeline: required: it is part of a build-validation policy's key`,
      `${at}.repos.api.branchPolicies[0].matchKind: defaultBranch has no repository: it applies to the default branch of every repository, so the entry goes in the project's branchPolicies`,
    ]);
  });

  it("an unknown type or field is refused by the schema with its path", () => {
    const issues = policyIssues(policy({ branchPolicies: [{ type: "nope", refName: "main" }], repoPolicies: [{ type: "path-length", extra: 1 }] }));
    expect(issues.map((i) => i.path)).toEqual(expect.arrayContaining([`${at}.branchPolicies[0].type`, `${at}.repoPolicies[0].extra`]));
  });
});
