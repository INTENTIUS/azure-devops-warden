/**
 * The `branch-policies` cycle: the branch policy configurations a project
 * declares, project-wide in `branchPolicies` and per repository in
 * `repos.<name>.branchPolicies`. Types: minimum reviewers, build validation,
 * required reviewers, comment resolution, work item linking, merge strategy
 * and status check. The requests, the key and the matching are in
 * `_policies.ts`; deletes are of type `branch-policy`.
 */

import { BRANCH_POLICY_TYPES } from "../config/policy-key.js";
import { applyPolicy, buildDesiredPolicies, diffPolicies, dumpPolicies, fetchLivePolicies, policyFieldPathOf, type PolicyCycleSpec } from "./_policies.js";
import { defineCycle } from "./_shared.js";

export const BRANCH_POLICIES: PolicyCycleSpec = {
  name: "branch-policies",
  resourceType: "branch-policy",
  section: "branchPolicies",
  types: BRANCH_POLICY_TYPES,
  branchScoped: true,
};

export const branchPoliciesCycle = defineCycle({
  name: BRANCH_POLICIES.name,
  verb: "policy-guardrail",
  scopeKind: "project",
  ownedTypes: ["branch-policy"],
  buildDesired: (scope) => buildDesiredPolicies(BRANCH_POLICIES, scope),
  declaredObjects: (desired) => desired.items.length,
  fetchLive: (ctx, desired) => fetchLivePolicies(BRANCH_POLICIES, ctx, desired),
  diff: (desired, live, ctx) => diffPolicies(BRANCH_POLICIES, desired, live, ctx),
  apply: (ctx, entry) => applyPolicy(BRANCH_POLICIES, ctx, entry),
  fieldPath: (scope, entry, field) => policyFieldPathOf(BRANCH_POLICIES, scope, entry.key, field),
  dump: (ctx) => dumpPolicies(BRANCH_POLICIES, ctx),
});
