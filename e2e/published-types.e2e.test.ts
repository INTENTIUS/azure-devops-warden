/**
 * The package as a consumer gets it, after `npm run build` (just e2e builds
 * first): a policy written as `export default { ... } satisfies
 * GovernanceConfig` typechecks against the published declarations in
 * dist/types, and a misspelt key or an unknown `owned` name does not.
 *
 * The policy imports `@intentius/azure-devops-warden` by name, which resolves
 * through package.json `exports` to dist/types/index.d.ts, as it would in a
 * project that installed the package. The failing policies are held in
 * memory, so the test writes nothing.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../examples/governance.ts", import.meta.url));
const TYPES = fileURLToPath(new URL("../dist/types/index.d.ts", import.meta.url));
const BUNDLE = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

/** Typecheck one policy file, given by path (read from disk) or as text held at a virtual path beside the example. */
function diagnostics(file: string, text?: string): string[] {
  const host = ts.createCompilerHost(OPTIONS);
  if (text !== undefined) {
    const readFile = host.readFile.bind(host);
    const getSourceFile = host.getSourceFile.bind(host);
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (f) => f === file || fileExists(f);
    host.readFile = (f) => (f === file ? text : readFile(f));
    host.getSourceFile = (f, lang, onError, create) => (f === file ? ts.createSourceFile(f, text, lang) : getSourceFile(f, lang, onError, create));
  }
  const program = ts.createProgram([file], OPTIONS, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

const virtual = `${ROOT}examples/__published-types-check.ts`;

describe("the published types", () => {
  it("are built", () => {
    expect(existsSync(TYPES), `${TYPES} is missing; run npm run build`).toBe(true);
  });

  it("resolve the package name to dist/types", () => {
    const resolved = ts.resolveModuleName("@intentius/azure-devops-warden", EXAMPLE, OPTIONS, ts.sys).resolvedModule;
    expect(resolved?.resolvedFileName).toBe(TYPES);
  });

  it("accept examples/governance.ts, which uses satisfies GovernanceConfig", () => {
    expect(readFileSync(EXAMPLE, "utf-8")).toContain("satisfies GovernanceConfig");
    expect(diagnostics(EXAMPLE)).toEqual([]);
  });

  it("refuse a misspelt key and an unknown owned name", () => {
    const misspelt = diagnostics(
      virtual,
      'import type { GovernanceConfig } from "@intentius/azure-devops-warden";\nexport default { orgs: { acme: { projects: { P: { repoz: {} } } } } } satisfies GovernanceConfig;\n',
    );
    expect(misspelt.join("\n")).toMatch(/repoz/);
    const owned = diagnostics(
      virtual,
      'import type { GovernanceConfig } from "@intentius/azure-devops-warden";\nexport default { orgs: { acme: { owned: ["branch-policies"] } } } satisfies GovernanceConfig;\n',
    );
    expect(owned.join("\n")).toMatch(/branch-policies/);
  });

  it("accept an empty policy", () => {
    expect(diagnostics(virtual, 'import type { GovernanceConfig } from "@intentius/azure-devops-warden";\nexport default {} satisfies GovernanceConfig;\n')).toEqual([]);
  });
});

describe("the published bundle", () => {
  it("does not import @intentius/chant at run time, since chant is a devDependency", () => {
    const text = readFileSync(BUNDLE, "utf-8");
    expect(text).not.toMatch(/(?:from\s*|import\(\s*)["']@intentius\/chant[/"']/);
  });

  it("loads and exports the policy loader, the client, the runner and the cycle contract", async () => {
    const mod = (await import(BUNDLE)) as Record<string, unknown>;
    for (const name of ["loadGovernancePolicy", "resolveScopes", "createClient", "parseConnectionFlags", "runReconcile", "defineCycle", "reconcileCommand"]) {
      expect(typeof mod[name]).toBe("function");
    }
  });
});
