/**
 * `azure-devops-warden report`: what the warden holds in the organization,
 * and the settings it cannot hold. Sends only reads.
 *
 *   0  the report was written, whatever it found
 *   2  bad arguments or a bad policy; nothing was sent
 *   3  a read failed, the identity was refused, the request budget ran out,
 *      or the report could not be written
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { clientFromConnection, type AzureDevOpsClient } from "../auth/client.js";
import { exitCodeOf } from "../auth/errors.js";
import { CONNECTION_FLAGS_HELP, parseConnectionFlags, type Connection } from "../auth/options.js";
import { loadGovernancePolicy, type ConfigMode } from "../config/load.js";
import { GovernanceConfigError } from "../config/errors.js";
import { requireConfigPath } from "../config/resolve.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import { buildReport, renderMarkdown } from "../report/report.js";
import { policyForOrganization } from "./reconcile.js";
import type { Command, CommandIO } from "./registry.js";

const BIN = "azure-devops-warden";

/** A bad argument: exit 2, nothing sent. */
export class ReportArgError extends Error {
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "ReportArgError";
  }
}

export interface ReportArgs {
  config?: string;
  configMode: ConfigMode;
  format: "md" | "json";
  out?: string;
}

export const REPORT_HELP = [
  `Usage: ${BIN} report --org <name> --token-env <VAR> [flags]`,
  "",
  "Report what the warden holds in the organization (per scope and cycle: objects declared, matching and drifted,",
  "and whether the cycle runs on a preview API), the warnings the cycles raise, and the settings the warden cannot",
  "hold, each with the page to check it on. Only GET requests are sent.",
  "",
  "Flags:",
  "  --config <file>                 Policy file (default: governance.yml, else governance.ts, in the working directory)",
  "  --config-mode fold|run|check    How a .ts policy is read: folded without running it (default), run, or both and compared",
  "  --format md|json                md (default) or json, which validates against schemas/report.schema.json",
  "  --out <file>                    Write the report to this file (default: standard output)",
  "",
  "Connection:",
  CONNECTION_FLAGS_HELP,
  "",
  "Exit codes: 0 the report was written, 2 bad arguments or policy,",
  "3 a read failed, the identity was refused, the request budget ran out or the file could not be written.",
  "",
].join("\n");

/** Parse the flags left after the connection flags are taken out. Throws `ReportArgError`. */
export function parseReportArgs(argv: readonly string[]): ReportArgs {
  const args: ReportArgs = { configMode: "fold", format: "md" };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new ReportArgError(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const value = (): string => {
      const v = eq > 0 ? raw.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "" || (eq < 0 && v.startsWith("--"))) throw new ReportArgError(`${flag} needs a value`);
      return v;
    };
    if (seen.has(flag)) throw new ReportArgError(`${flag} is given more than once`);
    seen.add(flag);
    switch (flag) {
      case "--config":
        args.config = value();
        break;
      case "--config-mode": {
        const v = value();
        if (v !== "fold" && v !== "run" && v !== "check") throw new ReportArgError(`--config-mode must be fold, run or check, not '${v}'`);
        args.configMode = v;
        break;
      }
      case "--format": {
        const v = value();
        if (v !== "md" && v !== "json") throw new ReportArgError(`--format must be md or json, not '${v}'`);
        args.format = v;
        break;
      }
      case "--out":
        args.out = value();
        break;
      default:
        throw new ReportArgError(`unknown flag for report: ${flag}. Run ${BIN} report --help for the flags.`);
    }
  }
  return args;
}

export interface ReportDeps {
  /** The cycles the report covers. Default: `CYCLE_REGISTRY`. Tests pass their own. */
  cycles?: Readonly<Record<string, AnyCycle>>;
  /** Build the client from the connection. Default: `clientFromConnection`. */
  client?: (connection: Connection) => AzureDevOpsClient;
}

export function reportCommand(deps: ReportDeps = {}): Command {
  return {
    name: "report",
    summary: "Report what the warden holds and the settings it cannot hold",
    help: REPORT_HELP,
    run: (argv, io) => runReportCommand(argv, io, deps),
  };
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runReportCommand(argv: string[], io: CommandIO, deps: ReportDeps): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.stderr.write(`${BIN}: error: ${message}\n`);
    return code;
  };

  let connection: Connection;
  let args: ReportArgs;
  let loaded: Awaited<ReturnType<typeof loadGovernancePolicy>>;
  let configPath: string;
  try {
    const parsed = parseConnectionFlags(argv, io.env);
    connection = parsed.connection;
    args = parseReportArgs(parsed.rest);
    configPath = requireConfigPath(args.config === undefined ? undefined : resolve(io.cwd, args.config), io.cwd);
    loaded = await loadGovernancePolicy(configPath, args.configMode);
  } catch (err) {
    if (err instanceof ReportArgError || err instanceof GovernanceConfigError || exitCodeOf(err) === 2) return fail(2, errMsg(err));
    throw err;
  }

  let config;
  try {
    config = policyForOrganization(loaded.config, connection.organization).config;
  } catch (err) {
    return fail(2, `${configPath}: ${errMsg(err)}`);
  }

  const client = (deps.client ?? clientFromConnection)(connection);
  let text: string;
  let failed: boolean;
  try {
    const report = await buildReport({
      organization: connection.organization,
      config,
      client,
      cycles: Object.values(deps.cycles ?? CYCLE_REGISTRY),
      requestBudget: connection.requestBudget,
      provenance: loaded.provenance,
    });
    failed = report.failures.length > 0;
    text = args.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
    for (const f of report.failures) io.stderr.write(`${BIN}: error: ${f.scope === "" ? f.cycle : `${f.scope} ${f.cycle}`}: ${f.error}\n`);
  } catch (err) {
    return fail(exitCodeOf(err) ?? 3, `report failed: ${errMsg(err)}`);
  }

  if (args.out === undefined) {
    io.stdout.write(text);
    return failed ? 3 : 0;
  }
  const file = resolve(io.cwd, args.out);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  } catch (err) {
    return fail(3, `failed to write the report to "${args.out}": ${errMsg(err)}`);
  }
  io.stdout.write(`wrote ${args.out}\n`);
  return failed ? 3 : 0;
}
