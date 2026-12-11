import type { Env } from "../auth/options.js";
import type { Command, Output } from "./registry.js";

export type { Output } from "./registry.js";

export const BIN_NAME = "azure-devops-warden";

export interface CliOptions {
  version: string;
  commands: Record<string, Command>;
  stdout: Output;
  stderr: Output;
  /** The environment commands read. Default `process.env`. */
  env?: Env;
  /** The directory commands resolve paths against. Default `process.cwd()`. */
  cwd?: string;
}

/** The text `--help` prints. */
export function usage(commands: Record<string, Command>): string {
  const names = Object.keys(commands);
  const lines = [`Usage: ${BIN_NAME} <command> [flags]`, "", "Commands:"];
  if (names.length === 0) {
    lines.push("  (none)");
  } else {
    const width = Math.max(...names.map((n) => n.length));
    for (const name of names) lines.push(`  ${name.padEnd(width)}  ${commands[name].summary}`);
  }
  lines.push("", "Options:", "  -h, --help     Print this help and exit.", "  -v, --version  Print the version and exit.", "");
  lines.push("Exit codes: 0 success, 1 guardrail block, 2 argument or config error, 3 runtime error.", "");
  return lines.join("\n");
}

/** Dispatch argv to a command and return the exit code. Writes only to the given streams. */
export async function runCli(argv: string[], opts: CliOptions): Promise<number> {
  const sub = argv[0];
  const known = sub !== undefined && Object.hasOwn(opts.commands, sub) ? opts.commands[sub] : undefined;
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    opts.stdout.write(known?.help ?? usage(opts.commands));
    return 0;
  }
  if (sub === "--version" || sub === "-v") {
    opts.stdout.write(`${opts.version}\n`);
    return 0;
  }
  if (!known) {
    opts.stderr.write(`${BIN_NAME}: error: unknown command: ${sub}. Run ${BIN_NAME} --help for the commands.\n`);
    return 2;
  }
  return known.run(argv.slice(1), { stdout: opts.stdout, stderr: opts.stderr, env: opts.env ?? process.env, cwd: opts.cwd ?? process.cwd() });
}
