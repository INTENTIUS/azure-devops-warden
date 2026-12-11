/**
 * `reconcile --plan-json`: the run's plan as a part of a chant change-set
 * document (`@intentius/chant/change-set`).
 *
 * chant's `reconcilePlanPart` turns the reconcile change sets into the part;
 * chant reads the file back with `readChangeSetPartFile(part, "warden",
 * member, lexicon)` and composes it with the other members' parts.
 *
 * The flag name, the `--member` default and the part's shape are shared by
 * the wardens; only the lexicon label differs.
 */

import { basename, dirname, resolve } from "node:path";
import { reconcilePlanPart, type ChangeSetPart } from "@intentius/chant/change-set";
import type { ChangeSet, ChangeSetEntry, CycleError, DeferredWork } from "@intentius/chant/reconcile";
import { planAddress } from "../graph/ids.js";

/** The lexicon label a part carries on its member and entries. */
export const PLAN_PART_LEXICON = "azure-devops";

/**
 * The member name `--member` defaults to: the name of the directory the
 * policy file sits in, which is the member's directory in a chant workspace.
 * Undefined when that directory has no name (the filesystem root).
 */
export function defaultMemberName(configPath: string): string | undefined {
  const name = basename(dirname(resolve(configPath)));
  return name === "" ? undefined : name;
}

export interface PlanPartInput {
  member: string;
  /** Every change set the run diffed, one per cycle and scope. */
  changeSets: readonly ChangeSet[];
  /** Cycles that failed before they could plan. */
  errored?: readonly CycleError[];
  /** Cycles the request budget skipped. */
  deferred?: DeferredWork;
}

/**
 * The change sets with every entry's `address` set to {@link planAddress}, so
 * the part's entries land on the graph nodes the graph reader draws. A change
 * set's `org` is the scope id (`org:acme`, `project:acme/Platform`).
 */
export function addressChangeSets(changeSets: readonly ChangeSet[]): ChangeSet[] {
  return changeSets.map((cs) => ({
    ...cs,
    entries: cs.entries.map((e): ChangeSetEntry => ({ ...e, address: planAddress(cs.org, e) })),
  }));
}

/** Stands in for a value the part must not carry; {@link planPart} turns it into a `sensitive` attribute. */
export const REDACTED = "[sensitive]";

/** Resource types whose values can hold a secret: their attributes carry no values. */
export const SENSITIVE_TYPES: ReadonlySet<string> = new Set(["variable-group", "variable", "service-connection", "secure-file"]);

/** Field names that read as a secret wherever they appear. */
const SENSITIVE_FIELD = /secret|password|passwd|token|credential|api[-_]?key|private[-_]?key|certificate/i;

const isSensitive = (type: string, field: string): boolean => SENSITIVE_TYPES.has(type) || SENSITIVE_FIELD.test(field);

/**
 * The change sets with the values of sensitive types and fields replaced, so
 * neither the attributes nor the plan digest carry them. `before` and `after`
 * are not part of a chant part, but they feed the digest.
 */
export function redactChangeSets(changeSets: readonly ChangeSet[]): ChangeSet[] {
  const redactObject = (type: string, v: unknown): unknown => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return SENSITIVE_TYPES.has(type) && v !== undefined ? REDACTED : v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x !== undefined && isSensitive(type, k) ? REDACTED : x]));
  };
  return changeSets.map((cs) => ({
    ...cs,
    entries: cs.entries.map(
      (e): ChangeSetEntry => ({
        ...e,
        before: redactObject(e.resourceType, e.before),
        after: redactObject(e.resourceType, e.after),
        fields: e.fields?.map((f) => (isSensitive(e.resourceType, f.field) ? { ...f, before: f.before === undefined ? undefined : REDACTED, after: f.after === undefined ? undefined : REDACTED } : f)),
      }),
    ),
  }));
}

/**
 * The part for one reconcile run. A run where every cycle planned gives a
 * `planned` member whose digest covers the change sets. When a cycle errored
 * or the budget skipped one, the plan is incomplete, so the member is `failed`
 * with no plan digest (no gate can bind it) and an `error` naming what is
 * missing; the entries the other cycles planned stay in the part.
 */
export function planPart(input: PlanPartInput): ChangeSetPart {
  const built = reconcilePlanPart({ member: input.member, plan: addressChangeSets(redactChangeSets(input.changeSets)), lexicon: PLAN_PART_LEXICON });
  const part: ChangeSetPart = {
    ...built,
    entries: built.entries.map((e) => ({
      ...e,
      attributes: e.attributes?.map((a) => (a.before === REDACTED || a.after === REDACTED ? { path: a.path, sensitive: true as const } : a)),
    })),
  };
  const missing = [
    ...(input.errored ?? []).map((e) => `${e.name} @ ${e.org} errored in ${e.stage}: ${e.error}`),
    ...(input.deferred?.skippedCycles ?? []).map((c) => `${c} was deferred by the request budget`),
  ];
  if (missing.length === 0) return part;
  return {
    ...part,
    member: { ...part.member, status: "failed", planDigest: null, error: missing.join("; ") },
  };
}
