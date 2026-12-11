/**
 * Plan lines: one line per changed field, each naming the scope, the cycle,
 * the object and the field, and for a folded `.ts` policy the origin of the
 * value. A line stands on its own, so a plan can be filtered with grep.
 *
 *   project:acme/Platform repos: update repo api defaultBranch: "refs/heads/trunk" -> "refs/heads/main" <- direct
 *   project:acme/Platform repos: create repo docs defaultBranch: "refs/heads/main"
 *   project:acme/Platform repos: delete repo legacy
 *
 * An update carries one line per field it changes. A create carries one line
 * per field it sets, or one line without a field when it sets none. A delete
 * is one line without a field.
 */

import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import { formatOrigins, originAt, type FieldOrigin, type PolicyProvenance } from "./origin.js";

export interface PlanLine {
  scope: string;
  cycle: string;
  kind: ChangeSetEntry["kind"];
  resourceType: string;
  key: string;
  /** Absent on a delete, and on a create that sets no field. */
  field?: string;
  before?: unknown;
  after?: unknown;
  /** The policy path that sets the value, when the cycle names one. */
  path?: string;
  /** Present only for a folded `.ts` policy: where the value was written. */
  origins?: FieldOrigin[];
}

/** The fields a create sets, from its `after` value, in its key order. `previously` is a name, not a field, and is left out. */
function createdFields(after: unknown): Array<[string, unknown]> {
  if (after === null || typeof after !== "object" || Array.isArray(after)) return [];
  return Object.entries(after as Record<string, unknown>).filter(([k, v]) => v !== undefined && k !== "previously");
}

/** The plan lines of one change entry. `pathOf` maps a field to its policy path; `prov` is the folded policy's provenance. */
export function entryLines(
  scope: string,
  cycle: string,
  entry: ChangeSetEntry,
  pathOf: (field: string) => string | undefined,
  prov: PolicyProvenance | undefined,
): PlanLine[] {
  const base = { scope, cycle, kind: entry.kind, resourceType: entry.resourceType, key: entry.key };
  const withField = (field: string, before: unknown, after: unknown): PlanLine => {
    const line: PlanLine = { ...base, field, before, after };
    const path = pathOf(field);
    if (path !== undefined) line.path = path;
    if (prov) line.origins = path === undefined ? [] : originAt(prov, path);
    return line;
  };
  if (entry.kind === "delete") return [{ ...base }];
  if (entry.kind === "update") return (entry.fields ?? []).map((f) => withField(f.field, f.before, f.after));
  const fields = createdFields(entry.after);
  if (fields.length === 0) return [{ ...base }];
  return fields.map(([field, value]) => withField(field, undefined, value));
}

const value = (v: unknown): string => (v === undefined ? "<unset>" : JSON.stringify(v));

/** One plan line as text. */
export function formatPlanLine(l: PlanLine): string {
  let text = `${l.scope} ${l.cycle}: ${l.kind} ${l.resourceType} ${l.key}`;
  if (l.field !== undefined) {
    text += l.kind === "create" ? ` ${l.field}: ${value(l.after)}` : ` ${l.field}: ${value(l.before)} -> ${value(l.after)}`;
  }
  if (l.origins !== undefined) text += ` <- ${formatOrigins(l.origins)}`;
  return text;
}
