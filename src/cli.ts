#!/usr/bin/env node
/**
 * azure-devops-warden command line entry.
 *
 * Exit codes: 0 success, 1 guardrail block, 2 argument or config error,
 * 3 runtime error.
 */

import { pathToFileURL } from "node:url";
import { COMMAND_REGISTRY } from "./cli/registry.js";
import { BIN_NAME, runCli } from "./cli/run.js";
import pkg from "../package.json" with { type: "json" };

/** Inlined from package.json at build time, so it always matches the published version. */
const VERSION: string = pkg.version;

export async function run(argv: string[]): Promise<void> {
  const code = await runCli(argv, {
    version: VERSION,
    commands: COMMAND_REGISTRY,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exit(code);
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  run(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${BIN_NAME}: fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(3);
  });
}
