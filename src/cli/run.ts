import type { Command } from "./registry.js";

export const BIN_NAME = "azure-devops-warden";

export interface Output {
  write(text: string): unknown;
}

export interface CliOptions {
  version: string;
  commands: Record<string, Command>;
  stdout: Output;
  stderr: Output;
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
  if (sub === undefined || argv.includes("--help") || argv.includes("-h")) {
    opts.stdout.write(usage(opts.commands));
    return 0;
  }
  if (sub === "--version" || sub === "-v") {
    opts.stdout.write(`${opts.version}\n`);
    return 0;
  }
  const command = Object.hasOwn(opts.commands, sub) ? opts.commands[sub] : undefined;
  if (!command) {
    opts.stderr.write(`${BIN_NAME}: error: unknown command: ${sub}. Run ${BIN_NAME} --help for the commands.\n`);
    return 2;
  }
  return command.run(argv.slice(1));
}
