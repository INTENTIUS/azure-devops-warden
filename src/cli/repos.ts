/**
 * `azure-devops-warden repos`: write the organization's repositories in the
 * JSON `chant workspace check --forge-repos <file>` reads. Sends only GET.
 *
 *   0  the list was written
 *   2  bad arguments, or a --project the identity cannot read; nothing was written
 *   3  a request failed, the identity was refused, or the file could not be written
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequestBudget } from "../auth/budget.js";
import { clientFromConnection, type AzureDevOpsClient } from "../auth/client.js";
import { exitCodeOf } from "../auth/errors.js";
import { CONNECTION_FLAGS_HELP, parseConnectionFlags, type Connection } from "../auth/options.js";
import { forgeRepoList, UnknownProjectError } from "../repos-list.js";
import type { Command, CommandIO } from "./registry.js";

const BIN = "azure-devops-warden";

/** A bad argument: exit 2, nothing sent. */
export class ReposArgError extends Error {
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "ReposArgError";
  }
}

export interface ReposArgs {
  /** `--project a,b`; absent lists every project the identity can read. */
  projects?: string[];
  /** `--out`; absent writes to stdout. */
  out?: string;
}

export const REPOS_HELP = [
  `Usage: ${BIN} repos --org <name> --token-env <VAR> [flags]`,
  "",
  "Write the organization's repositories as the JSON `chant workspace check --forge-repos <file>` reads.",
  "Each repository is its HTTPS URL; a disabled repository is marked archived. Only GET requests are sent.",
  "",
  "Flags:",
  "  --project <a,b>   List only these projects (default: every project the identity can read)",
  "  --out <file>      Write the list to this file (default: standard output)",
  "",
  "Connection:",
  CONNECTION_FLAGS_HELP,
  "",
  "Exit codes: 0 the list was written, 2 bad arguments or a project the identity cannot read,",
  "3 a request failed or the file could not be written.",
  "",
].join("\n");

/** Parse the flags left after the connection flags are taken out. Throws `ReposArgError`. */
export function parseReposArgs(argv: readonly string[]): ReposArgs {
  const args: ReposArgs = {};
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new ReposArgError(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const value = (): string => {
      const v = eq > 0 ? raw.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "" || (eq < 0 && v.startsWith("--"))) throw new ReposArgError(`${flag} needs a value`);
      return v;
    };
    if (seen.has(flag)) throw new ReposArgError(`${flag} is given more than once`);
    seen.add(flag);
    switch (flag) {
      case "--project": {
        const names = value()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (names.length === 0) throw new ReposArgError("--project needs at least one project name");
        args.projects = names;
        break;
      }
      case "--out":
        args.out = value();
        break;
      default:
        throw new ReposArgError(`unknown flag for repos: ${flag}. Run ${BIN} repos --help for the flags.`);
    }
  }
  return args;
}

export interface ReposDeps {
  /** Build the client from the connection. Default: `clientFromConnection`. */
  client?: (connection: Connection) => AzureDevOpsClient;
}

export function reposCommand(deps: ReposDeps = {}): Command {
  return {
    name: "repos",
    summary: "Write the organization's repositories for chant workspace check --forge-repos",
    help: REPOS_HELP,
    run: (argv, io) => runReposCommand(argv, io, deps),
  };
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runReposCommand(argv: string[], io: CommandIO, deps: ReposDeps): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.stderr.write(`${BIN}: error: ${message}\n`);
    return code;
  };

  let connection: Connection;
  let args: ReposArgs;
  try {
    const parsed = parseConnectionFlags(argv, io.env);
    connection = parsed.connection;
    args = parseReposArgs(parsed.rest);
  } catch (err) {
    if (err instanceof ReposArgError || exitCodeOf(err) === 2) return fail(2, errMsg(err));
    throw err;
  }

  const client = (deps.client ?? clientFromConnection)(connection);
  let text: string;
  try {
    const list = await forgeRepoList(client, createRequestBudget(connection.requestBudget), args.projects);
    text = `${JSON.stringify(list, null, 2)}\n`;
  } catch (err) {
    if (err instanceof UnknownProjectError) return fail(2, err.message);
    return fail(exitCodeOf(err) ?? 3, `listing the repositories of ${connection.organization} failed: ${errMsg(err)}`);
  }

  if (args.out === undefined) {
    io.stdout.write(text);
    return 0;
  }
  const file = resolve(io.cwd, args.out);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  } catch (err) {
    return fail(3, `failed to write the repository list to "${args.out}": ${errMsg(err)}`);
  }
  io.stdout.write(`wrote ${args.out}\n`);
  return 0;
}
