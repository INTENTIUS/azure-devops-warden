import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { PolicyNotFoundError } from "./errors.js";

/**
 * The policy file a run reads. An explicit `--config` wins. Without one,
 * `governance.yml` in the working directory, or `governance.ts` there when
 * the `.yml` is absent. Undefined when none of them exists.
 */
export function resolveConfigPath(explicit: string | undefined, cwd: string = process.cwd()): string | undefined {
  if (explicit) return explicit;
  for (const name of ["governance.yml", "governance.ts"]) {
    const path = resolve(cwd, name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** `resolveConfigPath`, or a `PolicyNotFoundError` carrying the message every warden uses when there is nothing to read. */
export function requireConfigPath(explicit: string | undefined, cwd: string = process.cwd()): string {
  const path = resolveConfigPath(explicit, cwd);
  if (!path) throw new PolicyNotFoundError("no --config given and no governance.yml or governance.ts in the working directory");
  return path;
}
