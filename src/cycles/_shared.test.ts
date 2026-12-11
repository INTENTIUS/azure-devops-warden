import { describe, it, expect } from "vitest";
import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import { declaredFieldChanges, diffNamed, diffSingleton, isNotFound, policyFieldPath, projectApi } from "./_shared.js";
import { diffContext, projectScope } from "./_testutil.js";
import { CYCLE_REGISTRY } from "./registry.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { GOVERNANCE_VERBS } from "@intentius/chant/governance";
import { OWNED_TYPES } from "../config/types.js";

interface G {
  description?: string;
  previously?: string;
}

function named(desired: Record<string, G>, live: Array<[string, G]>, owned: string[] = []) {
  const out: ChangeSetEntry[] = [];
  const n = diffNamed<G, G>({
    resourceType: "variable-group",
    desired,
    live: new Map(live),
    compareFields: (d, l) => declaredFieldChanges(d, l),
    ctx: diffContext(projectScope(), owned),
    out,
  });
  return { n, out: out.map((e) => [e.kind, e.key, ...(e.fields ?? []).map((f) => `${f.field}:${String(f.before)}->${String(f.after)}`)]) };
}

describe("declaredFieldChanges", () => {
  it("compares only the fields the policy declares, never previously or an undefined one", () => {
    expect(declaredFieldChanges({ a: 1, b: undefined, previously: "old" }, { a: 2, b: 5, c: 9 })).toEqual([{ field: "a", before: 2, after: 1 }]);
    expect(declaredFieldChanges({}, { a: 2 })).toEqual([]);
  });

  it("diffSingleton plans one update or nothing", () => {
    const out: ChangeSetEntry[] = [];
    diffSingleton("pipeline-settings", "Platform", { x: true }, { x: true, y: false }, out);
    expect(out).toEqual([]);
    diffSingleton("pipeline-settings", "Platform", { x: true }, { x: false }, out);
    expect(out).toMatchObject([{ kind: "update", key: "Platform", fields: [{ field: "x", before: false, after: true }] }]);
  });
});

describe("diffNamed", () => {
  it("creates, updates, and leaves an undeclared live object alone without owned", () => {
    expect(named({ a: { description: "x" }, b: {} }, [["a", { description: "y" }], ["z", {}]])).toEqual({
      n: 2,
      out: [["update", "a", "description:y->x"], ["create", "b"]],
    });
  });

  it("deletes an undeclared live object when the type is owned", () => {
    expect(named({}, [["z", {}]], ["variable-group"]).out).toEqual([["delete", "z"]]);
  });

  it("matches names without regard to case", () => {
    expect(named({ Build: {} }, [["build", {}]], ["variable-group"]).out).toEqual([]);
  });

  it("plans a rename from previously as one update, and never deletes the old name", () => {
    expect(named({ release: { previously: "build", description: "r" } }, [["build", { description: "b" }]], ["variable-group"])).toEqual({
      n: 1,
      out: [["update", "release", "name:build->release", "description:b->r"]],
    });
  });

  it("ignores previously when the new name is live, or the old name is declared too", () => {
    expect(named({ release: { previously: "build" } }, [["release", {}], ["build", {}]]).out).toEqual([]);
    expect(named({ release: { previously: "build" }, build: {} }, [["build", {}]]).out).toEqual([["create", "release"]]);
  });
});

describe("helpers", () => {
  it("build project paths and policy paths", () => {
    const scope = projectScope("My App");
    expect(projectApi(scope, "_apis/build/generalsettings")).toBe("My%20App/_apis/build/generalsettings");
    expect(policyFieldPath(scope, "repos", "api", "defaultBranch")).toBe('orgs.acme.projects["My App"].repos.api.defaultBranch');
  });

  it("isNotFound is true for a 404 from the client only", () => {
    expect(isNotFound(new AzureDevOpsApiError("x", 404, "GET", "p"))).toBe(true);
    expect(isNotFound(new AzureDevOpsApiError("x", 500, "GET", "p"))).toBe(false);
    expect(isNotFound(new Error("404"))).toBe(false);
  });
});

describe("CYCLE_REGISTRY", () => {
  it("keys each cycle by its name, and each cycle stamps a governance verb and deletes only owned names", () => {
    for (const [key, cycle] of Object.entries(CYCLE_REGISTRY)) {
      expect(cycle.name).toBe(key);
      expect(GOVERNANCE_VERBS).toContain(cycle.verb);
      for (const t of cycle.ownedTypes) expect(OWNED_TYPES).toContain(t);
    }
  });
});
