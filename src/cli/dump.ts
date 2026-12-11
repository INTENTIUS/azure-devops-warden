/**
 * `azure-devops-warden dump`: write the live state of one or more projects as
 * a policy, for adopting them. Sends only reads.
 *
 *   0  the policy was written
 *   2  bad arguments, an unknown cycle, or a project the identity cannot read; nothing was written
 *   3  a request failed, the budget ran out, or the file could not be written
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRequestBudget } from "../auth/budget.js";
import { clientFromConnection, type AzureDevOpsClient } from "../auth/client.js";
import { exitCodeOf } from "../auth/errors.js";
import { CONNECTION_FLAGS_HELP, parseConnectionFlags, type Connection } from "../auth/options.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import { dumpPolicy } from "../dump/dump.js";
import { formatPolicy, type DumpFormat } from "../dump/format.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import { UnknownProjectError } from "../repos-list.js";
import { ReconcileArgError, selectCycles } from "./reconcile.js";
import type { Command, CommandIO } from "./registry.js";

const BIN = "azure-devops-warden";

/** A bad argument: exit 2, nothing sent. */
export class DumpArgError extends Error {
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "DumpArgError";
  }
}

export interface DumpArgs {
  /** `--project a,b`: the projects to write. */
  projects: string[];
  /** `--cycles a,b`; absent writes every registered cycle. */
  cycles?: string[];
  /** `--out`; absent writes to stdout. */
  out?: string;
  format: DumpFormat;
}

export const DUMP_HELP = [
  `Usage: ${BIN} dump --org <name> --token-env <VAR> --project <a,b> [flags]`,
  "",
  "Write the live state of the projects as a policy. Reconciling the policy against the same state",
  "plans nothing. It names objects, never ids, holds no secret value and no owned list.",
  "What cannot be written that way is left out and named in a comment. Only reads are sent.",
  "",
  "Flags:",
  "  --project <a,b>      The projects to write (required)",
  "  --cycles <a,b>       Write only these cycles' sections (default: all)",
  "  --format yml|ts      YAML (default), or a TypeScript module that satisfies GovernanceConfig",
  "                       (default ts when --out ends in .ts)",
  "  --out <file>         Write the policy to this file (default: standard output)",
  "",
  "Connection:",
  CONNECTION_FLAGS_HELP,
  "",
  "Exit codes: 0 the policy was written, 2 bad arguments or a project the identity cannot read,",
  "3 a request failed or the file could not be written.",
  "",
].join("\n");

const list = (flag: string, v: string): string[] => {
  const names = v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) throw new DumpArgError(`${flag} needs at least one name`);
  return names;
};

/** Parse the flags left after the connection flags are taken out. Throws `DumpArgError`. */
export function parseDumpArgs(argv: readonly string[]): DumpArgs {
  let projects: string[] | undefined;
  let cycles: string[] | undefined;
  let out: string | undefined;
  let format: DumpFormat | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new DumpArgError(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const value = (): string => {
      const v = eq > 0 ? raw.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "" || (eq < 0 && v.startsWith("--"))) throw new DumpArgError(`${flag} needs a value`);
      return v;
    };
    if (seen.has(flag)) throw new DumpArgError(`${flag} is given more than once`);
    seen.add(flag);
    switch (flag) {
      case "--project":
        projects = list(flag, value());
        break;
      case "--cycles":
        cycles = list(flag, value());
        break;
      case "--out":
        out = value();
        break;
      case "--format": {
        const v = value();
        if (v !== "yml" && v !== "ts") throw new DumpArgError(`--format must be yml or ts, not '${v}'`);
        format = v;
        break;
      }
      default:
        throw new DumpArgError(`unknown flag for dump: ${flag}. Run ${BIN} dump --help for the flags.`);
    }
  }
  if (projects === undefined) throw new DumpArgError("--project is required: name the projects to write");
  return { projects, cycles, out, format: format ?? (out?.toLowerCase().endsWith(".ts") ? "ts" : "yml") };
}

export interface DumpDeps {
  /** The cycles `dump` may write. Default: `CYCLE_REGISTRY`. */
  cycles?: Readonly<Record<string, AnyCycle>>;
  /** Build the client from the connection. Default: `clientFromConnection`. */
  client?: (connection: Connection) => AzureDevOpsClient;
}

export function dumpCommand(deps: DumpDeps = {}): Command {
  return {
    name: "dump",
    summary: "Write the live state of projects as a policy, for adopting them",
    help: DUMP_HELP,
    run: (argv, io) => runDumpCommand(argv, io, deps),
  };
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runDumpCommand(argv: string[], io: CommandIO, deps: DumpDeps): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.stderr.write(`${BIN}: error: ${message}\n`);
    return code;
  };

  let connection: Connection;
  let args: DumpArgs;
  let cycles: AnyCycle[];
  try {
    const parsed = parseConnectionFlags(argv, io.env);
    connection = parsed.connection;
    args = parseDumpArgs(parsed.rest);
    cycles = selectCycles(deps.cycles ?? CYCLE_REGISTRY, args.cycles);
  } catch (err) {
    if (err instanceof DumpArgError || err instanceof ReconcileArgError || exitCodeOf(err) === 2) return fail(2, errMsg(err));
    throw err;
  }

  const client = (deps.client ?? clientFromConnection)(connection);
  let text: string;
  let notes: string[];
  try {
    const result = await dumpPolicy({ client, budget: createRequestBudget(connection.requestBudget), cycles, projects: args.projects });
    notes = result.notes;
    text = formatPolicy(result.config, notes, args.format);
  } catch (err) {
    if (err instanceof UnknownProjectError) return fail(2, err.message);
    return fail(exitCodeOf(err) ?? 3, `dump of ${connection.organization} failed: ${errMsg(err)}`);
  }

  if (notes.length > 0) io.stderr.write(`${BIN}: dump left ${notes.length} item${notes.length > 1 ? "s" : ""} out; the comments at the top of the policy name ${notes.length > 1 ? "them" : "it"}\n`);
  if (args.out === undefined) {
    io.stdout.write(text);
    return 0;
  }
  const file = resolve(io.cwd, args.out);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  } catch (err) {
    return fail(3, `failed to write the policy to "${args.out}": ${errMsg(err)}`);
  }
  io.stdout.write(`wrote ${args.out}\n`);
  return 0;
}
