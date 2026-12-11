/**
 * Write a dumped policy as YAML or as a TypeScript module. Keys are sorted at
 * every level and lists keep the order the cycles gave them, so two dumps of
 * the same state are byte-identical. The notes go first, as comment lines.
 */

import { stringify } from "yaml";
import type { GovernanceConfig } from "../config/types.js";

export type DumpFormat = "yml" | "ts";

/** The package the `.ts` form imports its type from. */
export const PACKAGE_NAME = "@intentius/azure-devops-warden";

/** The value with every object's keys sorted and `undefined` dropped. Lists keep their order. */
export function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = sortedValue(v);
  }
  return out;
}

/** One note as comment lines: a line break in a note never ends the comment. */
const commentLines = (prefix: string, notes: readonly string[]): string[] =>
  notes.flatMap((n) => n.split(/\r?\n/)).map((line) => `${prefix} ${line}`.trimEnd());

const HEADER = [
  "Written by azure-devops-warden dump from the live state. Reconciling it against",
  "the same state plans nothing. It holds no owned list, so it deletes nothing.",
];

export function formatPolicy(config: GovernanceConfig, notes: readonly string[], format: DumpFormat): string {
  const value = sortedValue(config);
  const left = notes.length === 0 ? [] : ["", "Reported and not written:", ...notes.map((n) => `  ${n}`)];
  if (format === "ts") {
    return [
      ...commentLines("//", [...HEADER, ...left]),
      `import type { GovernanceConfig } from "${PACKAGE_NAME}";`,
      "",
      `export default ${JSON.stringify(value, null, 2)} satisfies GovernanceConfig;`,
      "",
    ].join("\n");
  }
  return [...commentLines("#", [...HEADER, ...left]), stringify(value, { lineWidth: 0, sortMapEntries: false })].join("\n");
}
