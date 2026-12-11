/**
 * A cycle that exists only for the hermetic suite: it keeps each declared
 * repository's default branch, over the repositories area the mock already
 * serves. It is not registered in the warden; the suite hands it to
 * `reconcileCommand({ cycles })`, so the command, the runner, the real
 * client and the mock are all exercised before the first real cycle exists.
 */

import { declaredFieldChanges, defineCycle, diffNamed, policyFieldPath, projectApi, type ChangeSetEntry } from "../src/cycles/_shared.js";

interface LiveRepo {
  id: string;
  name: string;
  defaultBranch?: string;
}

const ref = (branch: string): string => (branch.startsWith("refs/") ? branch : `refs/heads/${branch}`);

export const e2eReposCycle = defineCycle({
  name: "e2e-repos",
  verb: "org-unit",
  scopeKind: "project",
  ownedTypes: [],
  buildDesired(scope) {
    const repos = scope.config.repos;
    if (repos === undefined) return undefined;
    return Object.fromEntries(
      Object.entries(repos).map(([name, r]) => [name, r.defaultBranch === undefined ? {} : { defaultBranch: ref(r.defaultBranch) }]),
    ) as Record<string, { defaultBranch?: string }>;
  },
  async fetchLive({ client, scope, budget }) {
    const repos = await client.list<LiveRepo>("repositories", projectApi(scope, "_apis/git/repositories"), budget);
    return new Map(repos.map((r) => [r.name, r]));
  },
  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    diffNamed({ resourceType: "repo", desired, live, compareFields: (d, l) => declaredFieldChanges(d, l), ctx, out: entries });
    return { entries, managedCounts: {} };
  },
  async apply({ client, scope, budget }, entry) {
    if (entry.kind !== "update") throw new Error(`e2e-repos only updates; it was given a ${entry.kind} of ${entry.key}`);
    const id = (entry.before as LiveRepo).id;
    const body = Object.fromEntries((entry.fields ?? []).map((f) => [f.field, f.after]));
    await client.send("PATCH", "repositories", projectApi(scope, `_apis/git/repositories/${id}`), body, budget);
  },
  fieldPath: (scope, entry, field) => policyFieldPath(scope, "repos", entry.key, field),
});
