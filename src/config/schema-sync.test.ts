/**
 * `schemas/governance.schema.json` and `src/config/types.ts` describe the same
 * policy. This test reads the interfaces in `types.ts` with the TypeScript
 * compiler and compares every field with the schema: the same field names at
 * every level, every field optional, and each field's type the same on both
 * sides. A cycle that adds its section's fields to one file and not the other
 * fails here, with the interface and the field named.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { OWNED_TYPES } from "./types.js";
import { readGovernanceSchema } from "./validate.js";

const TYPES_FILE = fileURLToPath(new URL("./types.ts", import.meta.url));

/** A field's type, reduced to what JSON Schema can say about it. */
type Shape =
  | { kind: "string" | "boolean" | "number" | "integer" | "unknown" }
  | { kind: "enum"; values: string[] }
  | { kind: "ref"; name: string }
  | { kind: "array"; items: Shape }
  | { kind: "union"; of: Shape[] }
  | { kind: "map"; values: Shape };

/** An interface or a `$defs` entry: its fields, or open when it takes any field. */
interface ObjectShape {
  open: boolean;
  fields: Map<string, { optional: boolean; shape: Shape }>;
}

const show = (s: Shape): string => {
  switch (s.kind) {
    case "enum":
      return `enum(${s.values.join("|")})`;
    case "ref":
      return s.name;
    case "array":
      return `${show(s.items)}[]`;
    case "union":
      return `union(${s.of.map(show).sort().join("|")})`;
    case "map":
      return `Record<string, ${show(s.values)}>`;
    default:
      return s.kind;
  }
};

// ---------------------------------------------------------------------------
// The TypeScript side
// ---------------------------------------------------------------------------

function typeShape(node: ts.TypeNode, aliases: Map<string, ts.TypeNode>): Shape {
  if (node.kind === ts.SyntaxKind.StringKeyword) return { kind: "string" };
  if (node.kind === ts.SyntaxKind.BooleanKeyword) return { kind: "boolean" };
  if (node.kind === ts.SyntaxKind.NumberKeyword) return { kind: "number" };
  if (node.kind === ts.SyntaxKind.UnknownKeyword) return { kind: "unknown" };
  if (ts.isArrayTypeNode(node)) return { kind: "array", items: typeShape(node.elementType, aliases) };
  if (ts.isUnionTypeNode(node) && node.types.every((t) => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal))) {
    return { kind: "enum", values: node.types.map((t) => ((t as ts.LiteralTypeNode).literal as ts.StringLiteral).text).sort() };
  }
  if (ts.isUnionTypeNode(node)) {
    return {
      kind: "union",
      of: node.types.map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? { kind: "enum" as const, values: [t.literal.text] } : typeShape(t, aliases))),
    };
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    if (name === "Record" && node.typeArguments?.length === 2) return { kind: "map", values: typeShape(node.typeArguments[1], aliases) };
    if (name === "Array" && node.typeArguments?.length === 1) return { kind: "array", items: typeShape(node.typeArguments[0], aliases) };
    // A type alias that is a string union (such as a mode) compares as an enum; a named interface or alias stays a reference.
    const alias = aliases.get(name);
    if (alias && ts.isUnionTypeNode(alias)) return typeShape(alias, aliases);
    return { kind: "ref", name };
  }
  throw new Error(`schema-sync.test.ts cannot read the type \`${node.getText()}\`; extend typeShape() to cover it`);
}

function readTypes(): { objects: Map<string, ObjectShape>; aliases: Set<string> } {
  const sf = ts.createSourceFile(TYPES_FILE, readFileSync(TYPES_FILE, "utf-8"), ts.ScriptTarget.ES2022, true);
  const aliasNodes = new Map<string, ts.TypeNode>();
  for (const st of sf.statements) if (ts.isTypeAliasDeclaration(st)) aliasNodes.set(st.name.text, st.type);
  const objects = new Map<string, ObjectShape>();
  for (const st of sf.statements) {
    if (!ts.isInterfaceDeclaration(st)) continue;
    const shape: ObjectShape = { open: false, fields: new Map() };
    for (const m of st.members) {
      if (ts.isIndexSignatureDeclaration(m)) {
        shape.open = true;
        continue;
      }
      if (!ts.isPropertySignature(m) || !m.type) throw new Error(`${st.name.text}: a member that is not a typed property`);
      shape.fields.set(m.name.getText(), { optional: m.questionToken !== undefined, shape: typeShape(m.type, aliasNodes) });
    }
    objects.set(st.name.text, shape);
  }
  return { objects, aliases: new Set(aliasNodes.keys()) };
}

// ---------------------------------------------------------------------------
// The schema side
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const refName = (ref: string): string => {
  const m = /^#\/\$defs\/(.+)$/.exec(ref);
  if (!m) throw new Error(`unexpected $ref ${ref}`);
  return m[1];
};

function schemaShape(s: Json, where: string): Shape {
  if (typeof s.$ref === "string") return { kind: "ref", name: refName(s.$ref) };
  if (Array.isArray(s.anyOf)) return { kind: "union", of: (s.anyOf as Json[]).map((m, i) => schemaShape(m, `${where}|${i}`)) };
  if (Array.isArray(s.enum)) return { kind: "enum", values: (s.enum as string[]).slice().sort() };
  switch (s.type) {
    case "string":
    case "boolean":
    case "number":
    case "integer":
      return { kind: s.type };
    case "array":
      return { kind: "array", items: schemaShape(s.items as Json, `${where}[]`) };
    case "object":
      if (s.additionalProperties && typeof s.additionalProperties === "object" && !s.properties) {
        return { kind: "map", values: schemaShape(s.additionalProperties as Json, `${where}{}`) };
      }
      break;
    case undefined:
      return { kind: "unknown" };
  }
  throw new Error(`${where}: schema-sync.test.ts cannot read this schema node; extend schemaShape() to cover it`);
}

function schemaObject(s: Json): ObjectShape {
  const required = new Set((s.required as string[] | undefined) ?? []);
  const fields = new Map<string, { optional: boolean; shape: Shape }>();
  for (const [name, prop] of Object.entries((s.properties as Record<string, Json> | undefined) ?? {})) {
    fields.set(name, { optional: !required.has(name), shape: schemaShape(prop, name) });
  }
  return { open: s.additionalProperties !== false, fields };
}

function readSchema(schema: Json): Map<string, ObjectShape | Shape> {
  const out = new Map<string, ObjectShape | Shape>();
  out.set("GovernanceConfig", schemaObject(schema));
  for (const [name, def] of Object.entries((schema.$defs as Record<string, Json>) ?? {})) {
    out.set(name, def.type === "object" ? schemaObject(def) : schemaShape(def, name));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

/** Every disagreement between the interfaces in types.ts and the schema, one line each. */
function disagreements(schema: Json): string[] {
  const { objects, aliases } = readTypes();
  const defs = readSchema(schema);
  const out: string[] = [];
  for (const [name, ts_] of objects) {
    const def = defs.get(name);
    if (!def || !("fields" in def)) {
      out.push(`${name}: in types.ts, no object of that name in the schema's $defs`);
      continue;
    }
    if (ts_.open !== def.open) out.push(`${name}: ${ts_.open ? "open" : "closed"} in types.ts, ${def.open ? "open" : "closed"} in the schema`);
    for (const [field, t] of ts_.fields) {
      const s = def.fields.get(field);
      if (!s) {
        out.push(`${name}.${field}: in types.ts, not in the schema`);
        continue;
      }
      if (!t.optional) out.push(`${name}.${field}: required in types.ts; every policy field is optional`);
      if (!s.optional) out.push(`${name}.${field}: required in the schema; every policy field is optional`);
      if (show(t.shape) !== show(s.shape)) out.push(`${name}.${field}: ${show(t.shape)} in types.ts, ${show(s.shape)} in the schema`);
    }
    for (const field of def.fields.keys()) if (!ts_.fields.has(field)) out.push(`${name}.${field}: in the schema, not in types.ts`);
  }
  for (const name of defs.keys()) {
    if (objects.has(name)) continue;
    if (aliases.has(name)) continue; // an alias such as OwnedType, compared on its own below
    out.push(`${name}: in the schema's $defs, no interface of that name in types.ts`);
  }
  return out;
}

describe("the schema and the TypeScript types", () => {
  const schema = readGovernanceSchema();

  it("agree on every field at every level", () => {
    expect(disagreements(schema)).toEqual([]);
  });

  it("agree on the names owned accepts", () => {
    const def = (schema.$defs as Record<string, Json>).OwnedType;
    expect(def.enum).toEqual([...OWNED_TYPES]);
  });

  it("the comparison catches a field missing from either side, a type change and a closed section", () => {
    const copy = JSON.parse(JSON.stringify(schema)) as Json;
    const defs = copy.$defs as Record<string, Json>;
    const repo = defs.RepoConfig.properties as Record<string, Json>;
    delete repo.defaultBranch;
    repo.extra = { type: "string" };
    (defs.ProjectConfig.properties as Record<string, Json>).previously = { type: "boolean" };
    delete defs.BranchPolicyConfig.additionalProperties;
    expect(disagreements(copy)).toEqual(
      expect.arrayContaining([
        "RepoConfig.defaultBranch: in types.ts, not in the schema",
        "RepoConfig.extra: in the schema, not in types.ts",
        "ProjectConfig.previously: string in types.ts, boolean in the schema",
        "BranchPolicyConfig: closed in types.ts, open in the schema",
      ]),
    );
  });
});
