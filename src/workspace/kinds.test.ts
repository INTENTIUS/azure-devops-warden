import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test, expect } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import { parse as parseYaml } from "yaml";

// The forge-governance member kind (INTENTIUS/chant#5608): a data-only kinds
// file chant reads at the package's ./workspace-kinds subpath, and a JSON
// Schema that chant checks the member's governance file against (WSP012).

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readJson = (rel: string): any => JSON.parse(readFileSync(join(root, rel), "utf-8"));

const pkg = readJson("package.json");
const kinds = readJson("workspace-kinds.json");
const kind = kinds.kinds[0];
const schema = readJson(kind.memberFile.schema);
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);

// chant's own schema for a kinds file, as published at its
// ./workspace/*.schema.json subpath. memberFile needs chant 0.124.48 and
// graph.reader 0.124.49; an older chant drops the kind with WSP002.
const kindsSchemaPath = createRequire(import.meta.url).resolve("@intentius/chant/workspace/workspace-kinds.schema.json");
const validateKinds = new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(readFileSync(kindsSchemaPath, "utf-8")));

const sample = parseYaml(readFileSync(join(root, "examples", "governance.yml"), "utf-8"));

describe("forge-governance kinds file", () => {
  test("declares one kind, with the fields chant reads", () => {
    expect(kinds.schema).toBe(1);
    expect(kinds.kinds).toHaveLength(1);
    expect(kind.name).toBe("forge-governance");
    expect(kind.precedence).toBe(200);
    expect(kind.outputs).toEqual(["repos", "teams"]);
    expect(kind.graph.reader).toBe("dist/graph-reader.mjs");
    expect(kind.graph.config).toEqual({ dir: "{dir}", file: "governance.yml" });
  });

  test("names the drift reader the build writes, and the settings it takes from the environment", () => {
    expect(kind.drift.reader).toBe("dist/drift-reader.mjs");
    expect(kind.drift.config).toEqual({ dir: "{dir}", file: "governance.yml", tokenEnv: "AZDO_TOKEN", orgEnv: "AZDO_ORG", auth: "bearer" });
    expect(pkg.scripts["build:drift"]).toContain("src/drift/entry.ts");
    expect(pkg.scripts["build:drift"]).toContain(`--outfile=${kind.drift.reader}`);
    expect(pkg.scripts.build.trimEnd().endsWith("npm run build:drift")).toBe(true);
  });

  test("the build writes the graph reader the kind names", () => {
    expect(pkg.scripts["build:graph"]).toContain("src/graph/entry.ts");
    expect(pkg.scripts["build:graph"]).toContain(`--outfile=${kind.graph.reader}`);
    expect(pkg.scripts.build).toContain("npm run build:graph");
  });

  test("passes chant's workspace-kinds schema", () => {
    expect(validateKinds(kinds), JSON.stringify(validateKinds.errors)).toBe(true);
  });

  test("probes for the YAML file it checks and for a TypeScript policy", () => {
    expect(kind.probe).toEqual({ anyFile: [kind.memberFile.path, "governance.ts"] });
  });

  test("is exported and shipped by the package", () => {
    expect(pkg.exports["./workspace-kinds"]).toBe("./workspace-kinds.json");
    expect(pkg.files).toContain("workspace-kinds.json");
    expect(pkg.files).toContain("schemas");
    expect(pkg.files).toContain("dist");
  });
});

describe("forge-governance member file schema", () => {
  test("accepts the sample policy", () => {
    expect(validate(sample), JSON.stringify(validate.errors)).toBe(true);
  });

  test("accepts an empty policy, since every field is optional", () => {
    expect(validate({})).toBe(true);
  });

  test("refuses a policy that is not a map", () => {
    expect(validate([])).toBe(false);
  });

  test("refuses a misspelled field", () => {
    const bad = structuredClone(sample) as any;
    const first = bad.orgs[Object.keys(bad.orgs)[0]];
    first.projcts = {};
    expect(validate(bad)).toBe(false);
    expect(JSON.stringify(validate.errors)).toContain("projcts");
  });
});
