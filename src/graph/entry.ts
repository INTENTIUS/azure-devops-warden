/**
 * The module a `graph.reader` in workspace-kinds.json names (INTENTIUS/chant#4413).
 * chant's `graph` loads it in a reader project and calls it with the member's
 * directory; it loads the governance policy there and returns graph IR.
 *
 * The policy is read with the warden's own loader in `fold` mode, so a
 * `governance.ts` is reduced to its value without being run, and a YAML or
 * JSON policy goes through the same schema check. A `.ts` policy the fold
 * cannot evaluate is an error that names the expression, not an empty graph.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadGovernanceConfig } from "../config/load.js";
import { readGovernance, type GraphIR } from "./reader.js";

/** The policy file names a member may hold, in the order they are tried after the kind's configured one. */
const POLICY_FILES = ["governance.yml", "governance.yaml", "governance.json", "governance.ts"];

export default async function read(input: { dir: string; config: { file?: string } }): Promise<GraphIR> {
  const candidates = [input.config.file, ...POLICY_FILES].filter((f): f is string => typeof f === "string");
  const file = candidates.find((f) => existsSync(join(input.dir, f)));
  if (!file) throw new Error(`${input.dir} holds none of ${[...new Set(candidates)].join(", ")}`);
  return readGovernance(await loadGovernanceConfig(join(input.dir, file), "fold"), file);
}
