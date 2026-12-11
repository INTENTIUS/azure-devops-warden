/**
 * Checks a policy against `schemas/governance.schema.json` and reports each
 * problem with the field's path. The schema is the one source of what a policy
 * may say; `schema-sync.test.ts` keeps it in step with `types.ts`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { seg } from "../reconcile/origin.js";
import { PolicyValidationError, type PolicyIssue } from "./errors.js";

/** Where the schema sits relative to this module: from `src/config/` in the repository, from `dist/` in the package. */
const SCHEMA_CANDIDATES = ["../../schemas/governance.schema.json", "../schemas/governance.schema.json"];

export function readGovernanceSchema(): Record<string, unknown> {
  for (const rel of SCHEMA_CANDIDATES) {
    try {
      return JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf-8")) as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  throw new Error("governance.schema.json not found beside the package");
}

let compiled: ValidateFunction | undefined;
function validator(): ValidateFunction {
  compiled ??= new Ajv2020({ allErrors: true, strict: false }).compile(readGovernanceSchema());
  return compiled;
}

function pathOf(instancePath: string): string {
  if (instancePath === "") return "policy";
  const keys = instancePath
    .split("/")
    .slice(1)
    .map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"));
  // A list index is a number segment, a map key is a name. The schema's lists
  // are `owned` and the `branchPolicies` arrays, so a digits-only key that sits
  // under one of those is an index; elsewhere (a project named "2024") it is a key.
  const out: Array<string | number> = [];
  keys.forEach((k, i) => {
    const parent = keys[i - 1];
    const isIndex = /^\d+$/.test(k) && (parent === "owned" || parent === "branchPolicies");
    out.push(isIndex ? Number(k) : k);
  });
  return out.map(seg).join("").replace(/^\./, "");
}

function issueOf(e: ErrorObject): PolicyIssue {
  const base = pathOf(e.instancePath);
  switch (e.keyword) {
    case "additionalProperties": {
      const field = String((e.params as { additionalProperty: string }).additionalProperty);
      return { path: `${base === "policy" ? "" : base}${seg(field)}`.replace(/^\./, ""), message: "unknown field" };
    }
    case "enum":
      return { path: base, message: `unknown name; known names are ${(e.params as { allowedValues: unknown[] }).allowedValues.join(", ")}` };
    case "type":
      return { path: base, message: `must be ${(e.params as { type: string }).type}` };
    default:
      return { path: base, message: e.message ?? "invalid" };
  }
}

/** The problems in `value` as a policy, or an empty list when it is valid. */
export function policyIssues(value: unknown): PolicyIssue[] {
  const validate = validator();
  if (validate(value)) return [];
  return (validate.errors ?? []).map(issueOf);
}

/** Throws `PolicyValidationError` naming `file` and every problem's path. */
export function assertValidPolicy(value: unknown, file: string): void {
  const issues = policyIssues(value);
  if (issues.length > 0) throw new PolicyValidationError(file, issues);
}
