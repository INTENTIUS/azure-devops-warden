/**
 * Command registry: maps a subcommand name to its implementation.
 *
 * Commands add themselves here as they are built. The key must equal
 * `command.name`, so lookup and the help listing agree.
 */

export interface Command {
  name: string;
  /** One line shown in `--help`. */
  summary: string;
  /** Runs the command with the arguments after its name; resolves to the exit code. */
  run(argv: string[]): Promise<number>;
}

export const COMMAND_REGISTRY: Record<string, Command> = {};
