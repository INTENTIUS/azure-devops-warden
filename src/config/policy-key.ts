/**
 * The natural key of a policy configuration, shared by the policy check at
 * load, the graph reader, the plan part and the `branch-policies` and
 * `repo-policies` cycles, so all four name a configuration the same way.
 *
 * A policy configuration has no name and the warden keeps no state, so each
 * one is matched on a key built from what it is. The table, reviewed on
 * INTENTIUS/chant#5606:
 *
 *   type                                  base key                         discriminators
 *   minimum-reviewers, comment-resolution type, scope                      none
 *   work-item-linking, merge-strategy
 *   each repository policy                type, repository or project      none
 *   build-validation                      type, scope, pipeline            path filters
 *   status-check                          type, scope, genre/name          path filters
 *   required-reviewers                    type, scope                      path filters, then the sorted reviewer set
 *
 * Scope is the repository (or `*` for the whole project), then `refName`
 * taken exactly, then `matchKind` lower-cased. The default-branch form has no
 * repository and no `refName`. A repository policy's scope has no `refName`.
 *
 * The key string. A policy's key is readable, has no id in it and is built
 * from the policy file alone, so the graph reader can draw it without a call:
 *
 *   <type>:<branch>[:<pipeline> | :<genre>/<name>][:paths=<p1>;<p2>][:reviewers=<r1>;<r2>]
 *
 * where `<branch>` is the `refName` for `exact`, the `refName` followed by `*`
 * for `prefix` (a Git ref name cannot hold `*`), and `<default>` for the
 * default branch. A repository policy's key is its type. A change's key, and
 * the tail of its graph node id, is `<repo or *>/<policy key>`.
 *
 * The discriminators appear in a key only when they are needed to tell
 * entries apart: within one list (one repository, or the project), when
 * several entries share a base key, each gets its path filters, and those
 * still tied (required reviewers) get their reviewers as well. One policy on a
 * base key keeps the short key, so editing its paths or reviewers is an update
 * of the same node.
 */

/** The branch policy types the `branch-policies` cycle reconciles, as the policy names them. */
export const BRANCH_POLICY_TYPES = [
  "minimum-reviewers",
  "build-validation",
  "required-reviewers",
  "comment-resolution",
  "work-item-linking",
  "merge-strategy",
  "status-check",
] as const;
export type BranchPolicyType = (typeof BRANCH_POLICY_TYPES)[number];

/** The repository policy types the `repo-policies` cycle reconciles. */
export const REPO_POLICY_TYPES = ["case-enforcement", "maximum-file-size", "path-length", "reserved-names"] as const;
export type RepoPolicyType = (typeof REPO_POLICY_TYPES)[number];

export type PolicyType = BranchPolicyType | RepoPolicyType;

/** `matchKind` as the key holds it: lower-cased. */
export type MatchKind = "exact" | "prefix" | "defaultbranch";

/** Fields every branch policy entry may carry, whatever its type. */
export const BRANCH_COMMON_FIELDS = ["type", "refName", "matchKind", "isEnabled", "isBlocking"] as const;
/** Fields every repository policy entry may carry. */
export const REPO_COMMON_FIELDS = ["type", "isEnabled", "isBlocking"] as const;

/** The settings each type takes, as the policy names them. */
export const TYPE_FIELDS: Readonly<Record<PolicyType, readonly string[]>> = {
  "minimum-reviewers": [
    "minimumApproverCount",
    "creatorVoteCounts",
    "allowDownvotes",
    "resetOnSourcePush",
    "resetRejectionsOnSourcePush",
    "requireVoteOnLastIteration",
    "requireVoteOnEachIteration",
    "blockLastPusherVote",
  ],
  "build-validation": ["pipeline", "displayName", "queueOnSourceUpdateOnly", "manualQueueOnly", "validDuration", "pathFilters"],
  "required-reviewers": ["reviewers", "minimumApproverCount", "creatorVoteCounts", "message", "pathFilters"],
  "comment-resolution": [],
  "work-item-linking": [],
  "merge-strategy": ["allowSquash", "allowNoFastForward", "allowRebase", "allowRebaseMerge"],
  "status-check": ["statusName", "statusGenre", "invalidateOnSourceUpdate", "defaultDisplayName", "pathFilters"],
  "case-enforcement": ["enforceConsistentCase"],
  "maximum-file-size": ["maximumGitBlobSizeInBytes", "useUncompressedSize"],
  "path-length": ["maxPathLength"],
  "reserved-names": [],
};

/** How many discriminators a type has: 0 none, 1 path filters, 2 path filters then reviewers. */
export function discriminatorCount(type: string): 0 | 1 | 2 {
  if (type === "required-reviewers") return 2;
  if (type === "build-validation" || type === "status-check") return 1;
  return 0;
}

/** What the discriminators at each level are called, for a plan line. */
export const DISCRIMINATOR_NAMES = ["", "path filters", "path filters and reviewers"] as const;

export const isBranchPolicyType = (t: unknown): t is BranchPolicyType => typeof t === "string" && (BRANCH_POLICY_TYPES as readonly string[]).includes(t);
export const isRepoPolicyType = (t: unknown): t is RepoPolicyType => typeof t === "string" && (REPO_POLICY_TYPES as readonly string[]).includes(t);

/** `main` is `refs/heads/main`; a name that starts with `refs/` is kept as written. Case is kept: branch names are case sensitive. */
export function refNameOf(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

/** The policy's `matchKind` as the key holds it. Absent is `exact`. */
export function matchKindOf(matchKind: unknown): MatchKind {
  const m = typeof matchKind === "string" ? matchKind.toLowerCase() : "exact";
  return m === "prefix" ? "prefix" : m === "defaultbranch" ? "defaultbranch" : "exact";
}

/** The `<branch>` segment of a key. */
export function branchSegment(refName: string | undefined, matchKind: string): string {
  const m = matchKind.toLowerCase();
  if (m === "defaultbranch") return "<default>";
  if (m === "prefix") return `${refName ?? ""}*`;
  if (m === "exact") return refName ?? "";
  // A kind the reference does not name keeps its name, so it never collides with the three above.
  return `${refName ?? ""}?${m}`;
}

/** The parts of a key, with names (never ids). */
export interface KeyParts {
  type: string;
  /** The `<branch>` segment; absent for a repository policy. */
  branch?: string;
  /** The pipeline's name for a build policy, `genre/name` for a status check. */
  target?: string;
  /** Path filters in order. */
  paths?: readonly string[];
  /** Reviewer names. Sorted here, without regard to case. */
  reviewers?: readonly string[];
}

const sortedNames = (names: readonly string[]): string[] => [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));

/** The key at a discriminator level: 0 is the base key. */
export function keyAt(p: KeyParts, level: number): string {
  let key = p.type;
  if (p.branch !== undefined) key += `:${p.branch}`;
  if (p.target !== undefined) key += `:${p.target}`;
  if (level >= 1) key += `:paths=${(p.paths ?? []).join(";")}`;
  if (level >= 2) key += `:reviewers=${sortedNames(p.reviewers ?? []).join(";")}`;
  return key;
}

/**
 * The full key with names folded to one case where the service compares
 * them without regard to case (pipelines, reviewers): two entries with the
 * same comparison key are duplicates.
 */
export function comparisonKey(p: KeyParts): string {
  const n = discriminatorCount(p.type);
  const folded: KeyParts = {
    ...p,
    target: p.type === "build-validation" ? p.target?.toLowerCase() : p.target,
    reviewers: p.reviewers?.map((r) => r.toLowerCase()),
  };
  return keyAt(folded, n);
}

/**
 * The key of each entry of one list, in order: the base key, with the
 * discriminators appended within a group of several that share it.
 */
export function policyKeys(parts: readonly KeyParts[]): string[] {
  const keys = parts.map((p) => keyAt(p, 0));
  const groups = new Map<string, number[]>();
  keys.forEach((k, i) => groups.set(k, [...(groups.get(k) ?? []), i]));
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const n = discriminatorCount(parts[members[0]].type);
    if (n === 0) continue;
    for (const i of members) keys[i] = keyAt(parts[i], 1);
    if (n < 2) continue;
    const at1 = new Map<string, number[]>();
    for (const i of members) at1.set(keys[i], [...(at1.get(keys[i]) ?? []), i]);
    for (const tied of at1.values()) if (tied.length > 1) for (const i of tied) keys[i] = keyAt(parts[i], 2);
  }
  return keys;
}

type Obj = Record<string, unknown>;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The key parts of a branch policy entry as the policy writes it. */
export function declaredBranchParts(entry: Obj): KeyParts {
  const type = typeof entry.type === "string" ? entry.type : "";
  const matchKind = matchKindOf(entry.matchKind);
  const refName = matchKind === "defaultbranch" || typeof entry.refName !== "string" ? undefined : refNameOf(entry.refName);
  const parts: KeyParts = { type, branch: branchSegment(refName, matchKind), paths: strings(entry.pathFilters), reviewers: strings(entry.reviewers) };
  if (type === "build-validation") parts.target = typeof entry.pipeline === "string" ? entry.pipeline : "";
  if (type === "status-check") parts.target = statusTarget(entry.statusGenre, entry.statusName);
  return parts;
}

/** A status check's `genre/name`. A null or absent genre counts as empty. */
export function statusTarget(genre: unknown, name: unknown): string {
  return `${typeof genre === "string" ? genre : ""}/${typeof name === "string" ? name : ""}`;
}

/** The key parts of a repository policy entry: its type. */
export function declaredRepoParts(entry: Obj): KeyParts {
  return { type: typeof entry.type === "string" ? entry.type : "" };
}

/** The keys of a list of branch policy entries, as the graph reader and the cycle name them. */
export function branchPolicyKeys(list: readonly Obj[]): string[] {
  return policyKeys(list.map(declaredBranchParts)).map((k, i) => (list[i].type === undefined ? `policy-${i}` : k));
}

/** The keys of a list of repository policy entries. */
export function repoPolicyKeys(list: readonly Obj[]): string[] {
  return policyKeys(list.map(declaredRepoParts)).map((k, i) => (list[i].type === undefined ? `policy-${i}` : k));
}
