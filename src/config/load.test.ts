import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadGovernanceConfig, loadGovernancePolicy } from "./load.js";
import { GovernanceConfigError, PolicyNotDataError, PolicyNotFoundError, PolicyValidationError } from "./errors.js";
import { formatOrigins, originAt } from "../reconcile/origin.js";

const ex = (name: string) => resolve(import.meta.dirname, "..", "..", "examples", name);

/** A scratch directory holding one policy file; its contents are folded alone, so no other .ts file leaks in. */
function policyFile(name: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-policy-"));
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

describe("loadGovernanceConfig: the three formats", () => {
  it("a .ts policy folded, a .ts policy run, and the .yml load to the same object", async () => {
    const yml = await loadGovernanceConfig(ex("governance.yml"));
    const folded = await loadGovernanceConfig(ex("governance.ts"), "fold");
    const ran = await loadGovernanceConfig(ex("governance.ts"), "run");
    expect(folded).toEqual(yml);
    expect(ran).toEqual(yml);
    expect(yml.orgs?.acme.owned).toEqual(["branch-policy"]);
    expect(yml.orgs?.acme.projects?.Platform.previously).toBe("OldName");
  });

  it("loads a .json policy", async () => {
    const path = policyFile("governance.json", JSON.stringify({ orgs: { acme: { projects: { Platform: {} } } } }));
    expect((await loadGovernanceConfig(path)).orgs?.acme.projects).toEqual({ Platform: {} });
  });

  it("check mode passes when folding and running agree", async () => {
    await expect(loadGovernanceConfig(ex("governance.ts"), "check")).resolves.toBeTruthy();
  });

  it("a policy that reads the environment is refused by fold, with the line, and accepted by run", async () => {
    const err = await loadGovernanceConfig(ex("not-data.ts")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyNotDataError);
    expect((err as Error).message).toMatch(/not data/);
    expect((err as Error).message).toMatch(/\d+:\d+/);
    expect((err as GovernanceConfigError).exitCode).toBe(2);
    const ran = await loadGovernanceConfig(ex("not-data.ts"), "run");
    expect(ran.orgs?.acme.projects?.Platform).toBeDefined();
  });

  it("an undefined property is absent, the way JSON leaves it", async () => {
    const path = policyFile("governance.ts", 'const on = false;\nexport default { orgs: { o: { projects: { P: { previously: on ? "x" : undefined } } } } };\n');
    const folded = await loadGovernanceConfig(path, "fold");
    expect("previously" in (folded.orgs?.o.projects?.P ?? {})).toBe(false);
  });
});

describe("loadGovernanceConfig: every field is optional", () => {
  it("an empty policy loads", async () => {
    expect(await loadGovernanceConfig(policyFile("governance.json", "{}"))).toEqual({});
    expect(await loadGovernanceConfig(policyFile("governance.yml", "{}\n"))).toEqual({});
    expect(await loadGovernanceConfig(policyFile("governance.ts", "export default {};\n"))).toEqual({});
  });

  it("an empty YAML file, or one holding only comments, is an empty policy", async () => {
    expect(await loadGovernanceConfig(policyFile("governance.yml", "# nothing yet\n"))).toEqual({});
  });

  it("an org with no projects, and a project with no sections, load", async () => {
    const cfg = await loadGovernanceConfig(policyFile("governance.yml", "orgs:\n  acme: {}\n  other:\n    projects:\n      P: {}\n"));
    expect(Object.keys(cfg.orgs ?? {})).toEqual(["acme", "other"]);
  });
});

describe("loadGovernanceConfig: a bad policy is a PolicyValidationError carrying the field path", () => {
  const issuesOf = async (name: string, text: string) => {
    const err = await loadGovernanceConfig(policyFile(name, text)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyValidationError);
    expect((err as PolicyValidationError).exitCode).toBe(2);
    return { err: err as PolicyValidationError, paths: (err as PolicyValidationError).issues.map((i) => i.path) };
  };

  it("an unknown field at the top, org, project and repo levels", async () => {
    const { paths, err } = await issuesOf(
      "governance.yml",
      "bogus: 1\norgs:\n  acme:\n    nope: 1\n    projects:\n      Platform:\n        extra: 1\n        repos:\n          api:\n            wrong: 1\n",
    );
    expect(paths).toEqual(expect.arrayContaining(["bogus", "orgs.acme.nope", "orgs.acme.projects.Platform.extra", "orgs.acme.projects.Platform.repos.api.wrong"]));
    expect(err.message).toContain("orgs.acme.projects.Platform.extra: unknown field");
  });

  it("a wrong type names the path and the expected type", async () => {
    const { err } = await issuesOf("governance.yml", "orgs:\n  acme:\n    projects:\n      Platform:\n        previously: 5\n");
    expect(err.message).toContain("orgs.acme.projects.Platform.previously: must be string");
  });

  it("an owned that is not a list is a type error", async () => {
    const { err } = await issuesOf("governance.yml", "orgs:\n  acme:\n    owned: branch-policy\n");
    expect(err.message).toContain("orgs.acme.owned: must be array");
  });

  it("an unknown name in owned names the index and the known names", async () => {
    const { err } = await issuesOf("governance.yml", "orgs:\n  acme:\n    owned: [branch-policy, branch-policies]\n");
    expect(err.message).toContain("orgs.acme.owned[1]: unknown name");
    expect(err.message).toContain("branch-policy");
  });

  it("a name with a hyphen or space appears as a quoted key", async () => {
    const { err } = await issuesOf("governance.yml", 'orgs:\n  my-org:\n    projects:\n      "My App":\n        nope: 1\n');
    expect(err.message).toContain('orgs["my-org"].projects["My App"].nope: unknown field');
  });

  it("the same errors come from a folded and a run .ts policy", async () => {
    const text = 'export default { orgs: { acme: { owned: ["nope"], projects: { P: { extra: true } } } } };\n';
    for (const mode of ["fold", "run"] as const) {
      const err = await loadGovernanceConfig(policyFile("governance.ts", text), mode).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PolicyValidationError);
      expect((err as Error).message).toContain("orgs.acme.owned[0]: unknown name");
      expect((err as Error).message).toContain("orgs.acme.projects.P.extra: unknown field");
    }
  });

  it("a policy that is not an object is refused", async () => {
    const { paths } = await issuesOf("governance.json", "[1]");
    expect(paths).toEqual(["policy"]);
  });

  it("a file that does not parse is a GovernanceConfigError", async () => {
    const err = await loadGovernanceConfig(policyFile("governance.json", "{ nope")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernanceConfigError);
    expect((err as Error).message).toContain("cannot parse");
  });
});

describe("loadGovernancePolicy: missing files", () => {
  it("a named file that does not exist is a PolicyNotFoundError", async () => {
    const err = await loadGovernancePolicy(join(tmpdir(), "adw-no-such", "governance.yml")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyNotFoundError);
    expect((err as GovernanceConfigError).exitCode).toBe(2);
  });
});

describe("loadGovernancePolicy: origins of a folded .ts policy", () => {
  it("records the argument that set each field", async () => {
    const { provenance } = await loadGovernancePolicy(ex("governance.ts"), "fold");
    expect(provenance).toBeDefined();
    const prev = originAt(provenance!, "orgs.acme.projects.Platform.repos.api.previously");
    expect(prev).toHaveLength(1);
    expect(prev[0].kind).toBe("composite-parameter");
    expect(formatOrigins(prev)).toMatch(/renamed\(\.\.\.\) argument previously at examples\/governance\.ts:\d+:\d+/);
    // A literal written in the policy itself.
    expect(originAt(provenance!, "orgs.acme.projects.Platform.previously")).toEqual([{ kind: "direct" }]);
    // The helper's own literal.
    expect(originAt(provenance!, "orgs.acme.projects.Platform.repos.api.defaultBranch")[0].kind).toBe("composite-literal");
  });

  it("run mode and YAML carry no provenance", async () => {
    expect((await loadGovernancePolicy(ex("governance.ts"), "run")).provenance).toBeUndefined();
    expect((await loadGovernancePolicy(ex("governance.yml"))).provenance).toBeUndefined();
  });
});
