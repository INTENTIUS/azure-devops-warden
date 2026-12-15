/**
 * The checks on `branchPolicies` and `repoPolicies` that the JSON Schema
 * cannot state: each entry names its type, carries only the fields of that
 * type and the parts of its key, and no two entries in one list share a key
 * (see `policy-key.ts`). Each problem is a `PolicyIssue`, so a policy that
 * fails one exits 2 at load, before any request.
 */

import { seg } from "../reconcile/origin.js";
import type { PolicyIssue } from "./errors.js";
import {
  BRANCH_COMMON_FIELDS,
  REPO_COMMON_FIELDS,
  TYPE_FIELDS,
  comparisonKey,
  declaredBranchParts,
  declaredRepoParts,
  isBranchPolicyType,
  isRepoPolicyType,
  keyAt,
  matchKindOf,
  type KeyParts,
  type PolicyType,
} from "./policy-key.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const pathOf = (keys: Array<string | number>): string => keys.map(seg).join("").replace(/^\./, "");

/** What one list's entries must hold, by the field that names a part of the key. */
const KEY_FIELDS: Readonly<Record<string, string>> = {
  "build-validation": "pipeline",
  "required-reviewers": "reviewers",
  "status-check": "statusName",
};

function checkList(list: unknown, at: Array<string | number>, kind: "branch" | "repo", inRepo: boolean, out: PolicyIssue[]): void {
  if (!Array.isArray(list)) return;
  const seen = new Map<string, number>();
  list.forEach((raw, i) => {
    if (!isObj(raw)) return;
    const here = [...at, i];
    const type = raw.type;
    const known = kind === "branch" ? isBranchPolicyType(type) : isRepoPolicyType(type);
    if (type === undefined) {
      out.push({ path: pathOf([...here, "type"]), message: "required: every policy entry names its type" });
      return;
    }
    if (!known) return; // the schema's enum reports it
    const t = type as PolicyType;
    const allowed = new Set<string>([...(kind === "branch" ? BRANCH_COMMON_FIELDS : REPO_COMMON_FIELDS), ...TYPE_FIELDS[t]]);
    for (const field of Object.keys(raw)) {
      if (!allowed.has(field)) out.push({ path: pathOf([...here, field]), message: `does not apply to a ${type} policy` });
    }
    if (kind === "branch") {
      const m = matchKindOf(raw.matchKind);
      if (m === "defaultbranch") {
        if (raw.refName !== undefined) out.push({ path: pathOf([...here, "refName"]), message: "a defaultBranch policy names no refName" });
        if (inRepo) {
          out.push({
            path: pathOf([...here, "matchKind"]),
            message: "defaultBranch has no repository: it applies to the default branch of every repository, so the entry goes in the project's branchPolicies",
          });
        }
      } else if (typeof raw.refName !== "string" || raw.refName === "") {
        out.push({ path: pathOf([...here, "refName"]), message: `required for matchKind ${m}` });
      }
    }
    const keyField = KEY_FIELDS[t];
    if (keyField !== undefined && raw[keyField] === undefined) {
      out.push({ path: pathOf([...here, keyField]), message: `required: it is part of a ${type} policy's key` });
    }
    const parts: KeyParts = kind === "branch" ? declaredBranchParts(raw) : declaredRepoParts(raw);
    const key = comparisonKey(parts);
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, i);
    } else {
      const firstPath = pathOf([...at, first]);
      out.push({
        path: pathOf(here),
        message: `has the same key as ${firstPath} (${keyAt(parts, 0)}); two entries with one key cannot be told apart, so the policy declares one of them`,
      });
    }
  });
}

/** The problems in a policy's `branchPolicies` and `repoPolicies` lists, or none. */
export function policyEntryIssues(policy: unknown): PolicyIssue[] {
  const out: PolicyIssue[] = [];
  const orgs = isObj(policy) && isObj(policy.orgs) ? policy.orgs : {};
  for (const [org, o] of Object.entries(orgs)) {
    const projects = isObj(o) && isObj(o.projects) ? o.projects : {};
    for (const [project, p] of Object.entries(projects)) {
      if (!isObj(p)) continue;
      const base: Array<string | number> = ["orgs", org, "projects", project];
      checkList(p.branchPolicies, [...base, "branchPolicies"], "branch", false, out);
      checkList(p.repoPolicies, [...base, "repoPolicies"], "repo", false, out);
      const repos = isObj(p.repos) ? p.repos : {};
      for (const [repo, r] of Object.entries(repos)) {
        if (!isObj(r)) continue;
        if (r.initialize === true && r.defaultBranch === undefined) {
          out.push({ path: pathOf([...base, "repos", repo, "initialize"]), message: "initialize commits to the default branch, so the repository also declares defaultBranch" });
        }
        checkList(r.branchPolicies, [...base, "repos", repo, "branchPolicies"], "branch", true, out);
        checkList(r.repoPolicies, [...base, "repos", repo, "repoPolicies"], "repo", true, out);
      }
    }
  }
  return out;
}
