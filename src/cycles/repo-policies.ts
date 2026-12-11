/**
 * The `repo-policies` cycle: the repository policy configurations a project
 * declares, project-wide in `repoPolicies` and per repository in
 * `repos.<name>.repoPolicies`. Types: case enforcement, maximum file size,
 * path length and reserved names. Each is keyed on its type and the
 * repository (or the project). The requests and the matching are in
 * `_policies.ts`; deletes are of type `repo-policy`.
 */

import { REPO_POLICY_TYPES } from "../config/policy-key.js";
import { applyPolicy, buildDesiredPolicies, diffPolicies, dumpPolicies, fetchLivePolicies, policyFieldPathOf, type PolicyCycleSpec } from "./_policies.js";
import { defineCycle } from "./_shared.js";

export const REPO_POLICIES: PolicyCycleSpec = {
  name: "repo-policies",
  resourceType: "repo-policy",
  section: "repoPolicies",
  types: REPO_POLICY_TYPES,
  branchScoped: false,
};

export const repoPoliciesCycle = defineCycle({
  name: REPO_POLICIES.name,
  verb: "policy-guardrail",
  scopeKind: "project",
  ownedTypes: ["repo-policy"],
  buildDesired: (scope) => buildDesiredPolicies(REPO_POLICIES, scope),
  declaredObjects: (desired) => desired.items.length,
  fetchLive: (ctx, desired) => fetchLivePolicies(REPO_POLICIES, ctx, desired),
  diff: (desired, live, ctx) => diffPolicies(REPO_POLICIES, desired, live, ctx),
  apply: (ctx, entry) => applyPolicy(REPO_POLICIES, ctx, entry),
  fieldPath: (scope, entry, field) => policyFieldPathOf(REPO_POLICIES, scope, entry.key, field),
  dump: (ctx) => dumpPolicies(REPO_POLICIES, ctx),
});
