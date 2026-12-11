import { describe, it, expect } from "vitest";
import { resolveScopes, parseScopeId, orgScopeId, projectScopeId } from "./scopes.js";

describe("resolveScopes", () => {
  it("projects Platform and Payments under acme resolve to three scopes, and nothing for a project the policy does not name", () => {
    const scopes = resolveScopes({ orgs: { acme: { projects: { Platform: {}, Payments: {} } } } });
    expect(scopes.map((s) => s.id)).toEqual(["org:acme", "project:acme/Platform", "project:acme/Payments"]);
    expect(scopes.map((s) => s.id)).not.toContain("project:acme/Other");
  });

  it("an empty policy has no scopes", () => {
    expect(resolveScopes({})).toEqual([]);
    expect(resolveScopes({ orgs: {} })).toEqual([]);
  });

  it("an org with no projects is one scope", () => {
    expect(resolveScopes({ orgs: { acme: {} } }).map((s) => s.id)).toEqual(["org:acme"]);
  });

  it("carries the project's previously, its config and its policy path", () => {
    const [, project] = resolveScopes({ orgs: { "my-org": { projects: { "My App": { previously: "Old", repos: { api: { previously: "old-api" } } } } } } });
    expect(project).toMatchObject({ kind: "project", org: "my-org", project: "My App", previously: "Old", path: 'orgs["my-org"].projects["My App"]' });
    expect(project.kind === "project" && project.config.repos?.api.previously).toBe("old-api");
  });

  it("two orgs keep their projects apart", () => {
    const ids = resolveScopes({ orgs: { a: { projects: { P: {} } }, b: { projects: { P: {} } } } }).map((s) => s.id);
    expect(ids).toEqual(["org:a", "project:a/P", "org:b", "project:b/P"]);
  });
});

describe("scope ids", () => {
  it("round trip through parseScopeId", () => {
    expect(parseScopeId(orgScopeId("acme"))).toEqual({ kind: "org", org: "acme" });
    expect(parseScopeId(projectScopeId("acme", "My App"))).toEqual({ kind: "project", org: "acme", project: "My App" });
  });
  it("refuses other forms", () => {
    for (const id of ["acme", "org:", "project:acme", "project:acme/", "group:acme/x", "org:a/b"]) expect(parseScopeId(id)).toBeUndefined();
  });
});
