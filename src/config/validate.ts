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
import { connectionCredentialIssues } from "./connection-check.js";
import { policyEntryIssues } from "./policy-check.js";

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
    const isIndex = /^\d+$/.test(k) && (parent === "owned" || parent === "branchPolicies" || parent === "tasks" || parent === "approvers" || parent === "businessDays" || parent === "repoPolicies" || parent === "pathFilters" || parent === "reviewers");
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
  if (validate(value)) return [...duplicateTaskChecks(value), ...policyEntryIssues(value), ...connectionCredentialIssues(value)];
  return (validate.errors ?? []).map(issueOf);
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Two task checks with one `displayName` on an environment cannot be told
 * apart, since the name is the check's key. The schema cannot say that, so it
 * is checked here, with names compared without regard to case.
 */
function duplicateTaskChecks(policy: unknown): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const orgs = isObj(policy) && isObj(policy.orgs) ? policy.orgs : {};
  for (const [org, o] of Object.entries(orgs)) {
    const projects = isObj(o) && isObj(o.projects) ? o.projects : {};
    for (const [project, p] of Object.entries(projects)) {
      const envs = isObj(p) && isObj(p.environments) ? p.environments : {};
      for (const [env, e] of Object.entries(envs)) {
        const checks = isObj(e) && isObj(e.checks) ? e.checks : {};
        const tasks = Array.isArray(checks.tasks) ? checks.tasks : [];
        const seen = new Map<string, number>();
        tasks.forEach((t, i) => {
          const name = isObj(t) && typeof t.displayName === "string" ? t.displayName.toLowerCase() : undefined;
          if (name === undefined) return;
          const first = seen.get(name);
          if (first === undefined) seen.set(name, i);
          else {
            const path = ["orgs", org, "projects", project, "environments", env, "checks", "tasks"].map(seg).join("").replace(/^\./, "") + seg(i);
            issues.push({ path: `${path}.displayName`, message: `duplicate displayName; checks.tasks[${first}] has it too, and the name is the check's key` });
          }
        });
      }
    }
  }
  return issues;
}

/** Throws `PolicyValidationError` naming `file` and every problem's path. */
export function assertValidPolicy(value: unknown, file: string): void {
  const issues = policyIssues(value);
  if (issues.length > 0) throw new PolicyValidationError(file, issues);
}
