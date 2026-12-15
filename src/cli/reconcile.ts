/**
 * `azure-devops-warden reconcile`: read the policy, connect to the
 * organization, run the selected cycles in a dry run or an apply, print the
 * plan, and exit with the code the sibling wardens use.
 *
 *   0  the run finished, a dry run that found drift included
 *   1  a guardrail blocked a cycle's apply
 *   2  bad arguments or a bad policy; nothing was sent
 *   3  a cycle errored, a change failed, or the request budget ran out
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { budgetSpentMessage, exitCodeOf } from "../auth/errors.js";
import { CONNECTION_FLAGS_HELP, parseConnectionFlags, type Connection } from "../auth/options.js";
import { clientFromConnection, type AzureDevOpsClient } from "../auth/client.js";
import { loadGovernancePolicy, type ConfigMode, type LoadedPolicy } from "../config/load.js";
import { requireConfigPath } from "../config/resolve.js";
import { GovernanceConfigError } from "../config/errors.js";
import type { GovernanceConfig } from "../config/types.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import { formatPlanLine } from "../reconcile/plan.js";
import { defaultMemberName, planPart } from "../reconcile/plan-part.js";
import { governanceDrift } from "../drift/reader.js";
import {
  AZURE_REPOS_REFUSAL,
  describeDriftIssue,
  driftIssueEnvironment,
  driftIssueForge,
  isRepoName,
  keepGovernanceDriftIssue,
  policyRepository,
} from "../drift/issue.js";
import type { ForgeFetch, ForgeTarget } from "@intentius/chant/pr-forge";
import { runReconcile, type WardenReconcileResult } from "../reconcile/runner.js";
import type { Command, CommandIO } from "./registry.js";

const BIN = "azure-devops-warden";

/** A bad argument: exit 2, nothing sent. */
export class ReconcileArgError extends Error {
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "ReconcileArgError";
  }
}

export interface ReconcileArgs {
  /** `--config`; absent reads governance.yml, else governance.ts, in the working directory. */
  config?: string;
  configMode: ConfigMode;
  mode: "dry-run" | "apply";
  /** `--cycles a,b`; absent runs every registered cycle. */
  cycles?: string[];
  /** In (0, 1]; absent leaves chant's 0.25. */
  removalCapFraction?: number;
  allowGuardrailOverride: boolean;
  /** `--plan-json`; the file the plan is written to as a chant change-set part. */
  planJson?: string;
  /** `--member`; the workspace member the part names. Absent uses the policy directory's name. */
  member?: string;
  /** `--drift-issue`; keep one forge issue tracking the drift this dry run finds. */
  driftIssue: boolean;
  /** `--drift-issue-repo`; the repository the issue lives in. */
  driftIssueRepo?: string;
  /** `--drift-issue-forge`; the forge kind, for a host chant does not know. */
  driftIssueForge?: string;
  /** `--drift-issue-token-env`; the variable holding the forge token. */
  driftIssueTokenEnv?: string;
}

export const RECONCILE_HELP = [
  `Usage: ${BIN} reconcile --org <name> --token-env <VAR> [flags]`,
  "",
  "Reconcile the organization with the policy. A dry run (the default) prints the plan and writes nothing.",
  "",
  "Policy and run:",
  "  --config <file>                 Policy file (default: governance.yml, else governance.ts, in the working directory)",
  "  --config-mode fold|run|check    How a .ts policy is read: folded without running it (default), run, or both and compared",
  "  --mode dry-run|apply            dry-run (default) plans; apply writes the plan",
  "  --cycles <a,b>                  Run only these cycles (default: all)",
  "  --removal-cap-fraction <f>      Largest fraction, in (0, 1], of one type's live objects an apply may delete (default 0.25)",
  "  --allow-guardrail-override      Apply a plan a guardrail blocked",
  "  --plan-json <file>              Write the plan as a chant change-set part (dry run only)",
  "  --member <name>                 Member the part names (default: the policy file's directory name); needs --plan-json or --drift-issue",
  "  --drift-issue                   Keep one issue open while drift exists, in the policy's repository on GitHub, GitLab or Forgejo (dry run only)",
  "  --drift-issue-repo <owner/name> Repository the issue lives in (default: the CI job's repository, else the origin remote)",
  "  --drift-issue-forge <kind>      github, gitlab or forgejo, for a host that is not github.com, gitlab.com or codeberg.org",
  "  --drift-issue-token-env <VAR>   Variable holding the forge token, not the Azure DevOps token (default: CHANT_<FORGE>_TOKEN, then the forge's own)",
  "",
  "Connection:",
  CONNECTION_FLAGS_HELP,
  "",
  "Exit codes: 0 the run finished (a dry run that found drift included), 1 a guardrail blocked an apply,",
  "2 bad arguments or policy, 3 a cycle errored, a change failed or the request budget ran out.",
  "",
].join("\n");

/** Parse the reconcile flags left after the connection flags are taken out. Throws `ReconcileArgError`. */
export function parseReconcileArgs(argv: readonly string[]): ReconcileArgs {
  const args: ReconcileArgs = { configMode: "fold", mode: "dry-run", allowGuardrailOverride: false, driftIssue: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith("--")) throw new ReconcileArgError(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const value = (): string => {
      const v = eq > 0 ? raw.slice(eq + 1) : argv[++i];
      if (v === undefined || v === "" || (eq < 0 && v.startsWith("--"))) throw new ReconcileArgError(`${flag} needs a value`);
      return v;
    };
    if (seen.has(flag)) throw new ReconcileArgError(`${flag} is given more than once`);
    seen.add(flag);
    switch (flag) {
      case "--config":
        args.config = value();
        break;
      case "--config-mode": {
        const v = value();
        if (v !== "fold" && v !== "run" && v !== "check") throw new ReconcileArgError(`--config-mode must be fold, run or check, not '${v}'`);
        args.configMode = v;
        break;
      }
      case "--mode": {
        const v = value();
        if (v !== "dry-run" && v !== "apply") throw new ReconcileArgError(`--mode must be dry-run or apply, not '${v}'`);
        args.mode = v;
        break;
      }
      case "--cycles": {
        const names = value()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (names.length === 0) throw new ReconcileArgError("--cycles needs at least one cycle name");
        args.cycles = names;
        break;
      }
      case "--removal-cap-fraction": {
        const v = value();
        const f = Number(v);
        if (!(f > 0 && f <= 1)) throw new ReconcileArgError(`--removal-cap-fraction must be a number above 0 and at most 1, not '${v}'`);
        args.removalCapFraction = f;
        break;
      }
      case "--allow-guardrail-override":
        if (eq > 0) throw new ReconcileArgError("--allow-guardrail-override takes no value");
        args.allowGuardrailOverride = true;
        break;
      case "--plan-json":
        args.planJson = value();
        break;
      case "--member": {
        const v = value();
        if (v.trim() === "") throw new ReconcileArgError("--member requires a non-empty name");
        args.member = v;
        break;
      }
      case "--drift-issue":
        if (eq > 0) throw new ReconcileArgError("--drift-issue takes no value");
        args.driftIssue = true;
        break;
      case "--drift-issue-repo": {
        const v = value();
        if (!isRepoName(v)) throw new ReconcileArgError(`--drift-issue-repo must be owner/name, got: ${v}`);
        args.driftIssueRepo = v;
        break;
      }
      case "--drift-issue-forge":
        args.driftIssueForge = value();
        break;
      case "--drift-issue-token-env":
        args.driftIssueTokenEnv = value();
        break;
      default:
        throw new ReconcileArgError(`unknown flag for reconcile: ${flag}. Run ${BIN} reconcile --help for the flags.`);
    }
  }
  if (args.planJson !== undefined && args.mode === "apply") {
    throw new ReconcileArgError("--plan-json writes a plan without applying it; it cannot be combined with --mode apply");
  }
  if (args.member !== undefined && args.planJson === undefined && !args.driftIssue) {
    throw new ReconcileArgError("--member names the member of the --plan-json part or the drift records; give it with --plan-json or --drift-issue");
  }
  if (args.driftIssue && args.mode === "apply") {
    throw new ReconcileArgError("--drift-issue tracks the drift a dry run finds; it cannot be combined with --mode apply");
  }
  if (args.driftIssue && args.cycles !== undefined) {
    throw new ReconcileArgError(
      "--drift-issue tracks the whole policy's drift; it cannot be combined with --cycles, whose run would read the other cycles' nodes as matching",
    );
  }
  for (const [flag, v] of [
    ["--drift-issue-repo", args.driftIssueRepo],
    ["--drift-issue-forge", args.driftIssueForge],
    ["--drift-issue-token-env", args.driftIssueTokenEnv],
  ] as const) {
    if (v !== undefined && !args.driftIssue) throw new ReconcileArgError(`${flag} configures the drift issue; give it with --drift-issue`);
  }
  return args;
}

/** The cycles `--cycles` names, in registry order, or every registered cycle. Throws `ReconcileArgError` naming the known ones. */
export function selectCycles(registry: Readonly<Record<string, AnyCycle>>, names: readonly string[] | undefined): AnyCycle[] {
  const known = Object.keys(registry);
  if (names === undefined) return Object.values(registry);
  const unknown = names.filter((n) => !Object.hasOwn(registry, n));
  if (unknown.length > 0) {
    throw new ReconcileArgError(
      `unknown cycle${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Known cycles: ${known.length > 0 ? known.join(", ") : "(none)"}`,
    );
  }
  return known.filter((n) => names.includes(n)).map((n) => registry[n]);
}

/** The policy narrowed to the organization the connection names. Throws `ReconcileArgError` when the policy does not declare it. */
export function policyForOrganization(config: GovernanceConfig, organization: string): { config: GovernanceConfig; others: string[] } {
  const names = Object.keys(config.orgs ?? {});
  const key = names.find((n) => n.toLowerCase() === organization.toLowerCase());
  if (key === undefined) {
    throw new ReconcileArgError(
      `the policy declares no organization named '${organization}' (it declares ${names.length > 0 ? names.join(", ") : "none"}); --org names the organization to reconcile`,
    );
  }
  return { config: { orgs: { [key]: config.orgs![key] } }, others: names.filter((n) => n !== key) };
}

export interface ReconcileDeps {
  /** The cycles `reconcile` may run. Default: `CYCLE_REGISTRY`. Tests pass their own. */
  cycles?: Readonly<Record<string, AnyCycle>>;
  /** Build the client from the connection. Default: `clientFromConnection`. */
  client?: (connection: Connection) => AzureDevOpsClient;
  /** The fetch chant's forge client uses for the drift issue. Default: the global fetch. Tests inject one. */
  forgeFetch?: ForgeFetch;
  /** The URL of the working directory's `origin` remote. Default: `git remote get-url origin` in the working directory. */
  remoteUrl?: (cwd: string) => string | undefined;
}

/** The `origin` remote's URL, or undefined when the directory has none or is not a checkout. */
function gitRemoteUrl(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function reconcileCommand(deps: ReconcileDeps = {}): Command {
  return {
    name: "reconcile",
    summary: "Reconcile the organization with the policy (dry run by default)",
    help: RECONCILE_HELP,
    run: (argv, io) => runReconcileCommand(argv, io, deps),
  };
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function runReconcileCommand(argv: string[], io: CommandIO, deps: ReconcileDeps): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.stderr.write(`${BIN}: error: ${message}\n`);
    return code;
  };

  // Everything that can be wrong with the arguments or the policy is found
  // here, before the client exists, so a run that exits 2 sends nothing.
  let connection: Connection;
  let args: ReconcileArgs;
  let cycles: AnyCycle[];
  let loaded: LoadedPolicy;
  let configPath: string;
  try {
    const parsed = parseConnectionFlags(argv, io.env);
    connection = parsed.connection;
    args = parseReconcileArgs(parsed.rest);
    cycles = selectCycles(deps.cycles ?? CYCLE_REGISTRY, args.cycles);
    configPath = requireConfigPath(args.config === undefined ? undefined : resolve(io.cwd, args.config), io.cwd);
    loaded = await loadGovernancePolicy(configPath, args.configMode);
  } catch (err) {
    if (err instanceof ReconcileArgError || err instanceof GovernanceConfigError || exitCodeOf(err) === 2) return fail(2, errMsg(err));
    throw err;
  }

  let scoped: { config: GovernanceConfig; others: string[] };
  try {
    scoped = policyForOrganization(loaded.config, connection.organization);
  } catch (err) {
    return fail(2, `${configPath}: ${errMsg(err)}`);
  }

  let member: string | undefined;
  if (args.planJson !== undefined || args.driftIssue) {
    member = args.member ?? defaultMemberName(configPath);
    if (member === undefined) return fail(2, `cannot name the member from "${configPath}"'s directory; give --member <name>`);
  }

  // The issue's repository and token are settled before the client exists, so
  // a run that refuses sends nothing to Azure DevOps.
  let issueTarget: ForgeTarget | undefined;
  if (args.driftIssue) {
    const where = policyRepository({
      repo: args.driftIssueRepo,
      forge: args.driftIssueForge,
      tokenEnv: args.driftIssueTokenEnv,
      env: io.env,
      remoteUrl: (deps.remoteUrl ?? gitRemoteUrl)(io.cwd),
    });
    if (where.kind === "azure-repos") return fail(2, `${AZURE_REPOS_REFUSAL} (${where.why})`);
    if (where.kind === "error") return fail(2, where.message);
    issueTarget = where.target;
  }

  const client = (deps.client ?? clientFromConnection)(connection);
  let result: WardenReconcileResult;
  try {
    result = await runReconcile({
      config: scoped.config,
      client,
      cycles,
      mode: args.mode,
      allowGuardrailOverride: args.allowGuardrailOverride,
      removalCapFraction: args.removalCapFraction,
      requestBudget: connection.requestBudget,
      provenance: loaded.provenance,
    });
  } catch (err) {
    return fail(exitCodeOf(err) ?? 3, `reconcile failed: ${errMsg(err)}`);
  }

  if (args.planJson !== undefined) {
    const part = planPart({ member: member!, changeSets: result.changeSets, errored: result.errored, deferred: result.deferred });
    try {
      writeFileSync(resolve(io.cwd, args.planJson), `${JSON.stringify(part, null, 2)}\n`, "utf-8");
    } catch (err) {
      return fail(3, `failed to write the plan to "${args.planJson}": ${errMsg(err)}`);
    }
  }

  for (const other of scoped.others) io.stdout.write(`orgs.${other} is not reconciled in this run: --org names ${connection.organization}\n`);
  const code = report(result, args, connection, io);
  if (issueTarget === undefined || code === 2) return code;

  const observedAt = new Date().toISOString();
  try {
    const kept = await keepGovernanceDriftIssue(driftIssueForge(issueTarget, deps.forgeFetch), {
      environment: driftIssueEnvironment(connection.organization),
      records: governanceDrift({ member: member!, observedAt, policy: scoped.config, changeSets: result.changeSets, errored: result.errored, deferred: result.deferred }).records,
      observedAt,
      ...(issueTarget.runUrl ? { runUrl: issueTarget.runUrl } : {}),
    });
    io.stdout.write(`${describeDriftIssue(kept)}\n`);
  } catch (err) {
    io.stderr.write(`${BIN}: error: keeping the drift issue failed: ${errMsg(err)}\n`);
    return 3;
  }
  return code;
}

/** Print the run and return its exit code. */
export function report(result: WardenReconcileResult, args: ReconcileArgs, connection: Connection, io: CommandIO): number {
  const out = (s: string) => io.stdout.write(`${s}\n`);
  const err = (s: string) => io.stderr.write(`${s}\n`);
  const OVERRIDE = "--allow-guardrail-override applies it anyway, and --removal-cap-fraction sets the cap";

  out(`${args.mode === "apply" ? "apply" : "dry run (nothing is written)"} for organization ${connection.organization}`);
  for (const cr of result.cycles) {
    const where = `${cr.org} ${cr.name}`;
    const { create, update, delete: del } = cr.counts;
    const errs = cr.errors?.length ?? 0;
    // A cycle that left declared objects out for errors has not found them in line, so it never says "no changes".
    const unplanned = `${errs} error${errs === 1 ? "" : "s"} left declared entries unplanned`;
    const counts = `${create} to create, ${update} to update, ${del} to delete`;
    if (create + update + del === 0) out(errs === 0 ? `${where}: no changes` : `${where}: ${unplanned}, and nothing else changes`);
    else out(errs === 0 ? `${where}: ${counts}` : `${where}: ${counts}; ${unplanned}`);
    for (const line of cr.lines) out(formatPlanLine(line));
    for (const w of cr.warnings) out(`${where}: warning: ${w}`);
    for (const e of cr.errors ?? []) err(`${BIN}: error: ${where}: ${e}`);
    if (!cr.guardrails.ok) {
      // chant's cap names its own option; the warden's flag for it is --removal-cap-fraction.
      const why = cr.guardrails.diagnostics.map((d) => d.message.replace("raise maxFraction", "raise --removal-cap-fraction")).join("; ");
      if (cr.guardrailBlocked) out(`${where}: blocked by a guardrail, nothing applied: ${why} ${OVERRIDE}.`);
      else if (result.mode === "dry-run") out(`${where}: a guardrail would block this apply: ${why} ${OVERRIDE}.`);
      else out(`${where}: guardrail overridden by --allow-guardrail-override: ${why}`);
    }
    if (result.mode === "apply" && !cr.guardrailBlocked && create + update + del > 0) {
      out(`${where}: applied ${cr.applied.length}, failed ${cr.failed.length}`);
      for (const f of cr.failed) err(`${BIN}: error: ${where}: ${f.entry.kind} ${f.entry.resourceType} ${f.entry.key} failed: ${f.error}`);
    }
  }
  for (const name of result.notDeclared) out(`${name}: no scope declares its section, so it sent nothing`);
  if (result.cycles.length === 0 && result.errored.length === 0 && result.deferred.skippedCycles.length === 0) {
    out("nothing to reconcile: no selected cycle has a section in the policy");
  }

  // One line per distinct error, with every cycle and scope it came from, so
  // an organization that turns the token away reports it once.
  const byMessage = new Map<string, string[]>();
  for (const e of result.errored) byMessage.set(e.error, [...(byMessage.get(e.error) ?? []), `${e.name} in ${e.org}`]);
  for (const [message, where] of byMessage) err(`${BIN}: error: ${message} (${where.join(", ")})`);

  const { skippedCycles, skippedEntries } = result.deferred;
  if (skippedCycles.length > 0 || skippedEntries.length > 0) {
    err(`${BIN}: error: ${budgetSpentMessage(connection.requestBudget)}`);
    if (skippedCycles.length > 0) err(`  not reached: ${skippedCycles.join(", ")}`);
    for (const s of skippedEntries) err(`  not applied: ${s.cycleName} ${s.entry.kind} ${s.entry.resourceType} ${s.entry.key}`);
  }

  if (result.policyErrors.length > 0) return 2;
  if (result.cycles.some((c) => c.guardrailBlocked)) return 1;
  if (!result.completed || result.cycles.some((c) => c.failed.length > 0)) return 3;
  return 0;
}
