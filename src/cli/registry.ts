/**
 * Command registry: maps a subcommand name to its implementation.
 *
 * Commands add themselves here as they are built. The key must equal
 * `command.name`, so lookup and the help listing agree.
 */

import type { Env } from "../auth/options.js";
import { dumpCommand } from "./dump.js";
import { reconcileCommand } from "./reconcile.js";
import { reportCommand } from "./report.js";
import { reposCommand } from "./repos.js";

export interface Output {
  write(text: string): unknown;
}

/** Where a command writes, and the environment and directory it reads. */
export interface CommandIO {
  stdout: Output;
  stderr: Output;
  env: Env;
  cwd: string;
}

export interface Command {
  name: string;
  /** One line shown in `--help`. */
  summary: string;
  /** The text `<command> --help` prints. */
  help?: string;
  /** Runs the command with the arguments after its name; resolves to the exit code. */
  run(argv: string[], io: CommandIO): Promise<number>;
}

const reconcile = reconcileCommand();
const repos = reposCommand();
const report = reportCommand();
const dump = dumpCommand();

export const COMMAND_REGISTRY: Record<string, Command> = {
  [reconcile.name]: reconcile,
  [repos.name]: repos,
  [report.name]: report,
  [dump.name]: dump,
};
