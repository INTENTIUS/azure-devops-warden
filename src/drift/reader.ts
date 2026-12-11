/**
 * The drift reader for a forge-governance member (INTENTIUS/chant#5609).
 *
 * `chant workspace drift --member <name>` imports `dist/drift-reader.mjs`
 * (`./entry.ts`) for a member of the `forge-governance` kind and calls it
 * with the member's directory. The reader loads the member's policy, runs
 * every registered cycle in dry-run against the organization, and answers
 * with drift stream lines: a start naming every node the graph reader draws
 * for the policy, one record per node, and a settle. It never writes.
 *
 * A record is one graph node (chant places a `warden` record by its address,
 * so the address is the node id): `in-sync` when no planned change falls
 * under it, `drifted` when some do, each planned change one attribute, and
 * `not-observed` when a cycle that covers it could not read. A change under a
 * node the graph does not draw (a live repository the policy does not list,
 * deleted under `owned`) is a record of its own with no node.
 *
 * The reader names no cycle. It runs whatever the registry holds and places
 * each change through `../graph/ids.ts`, the ids the graph reader and the
 * `--plan-json` part use. {@link readDrift} is the dry run as records, for
 * any caller that already holds a client and a policy.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  driftRecord,
  driftRecordLine,
  driftSettle,
  driftStart,
  type DriftAttribute,
  type DriftEvidence,
  type DriftLine,
  type DriftRecord,
  type DriftStartLine,
  type DriftUnobserved,
} from "@intentius/chant/drift-record";
import type { DriftReaderInput, DriftReaderOutput } from "@intentius/chant/workspace/drift-reader";
import type { ChangeSet, ChangeSetEntry, CycleError, DeferredWork } from "@intentius/chant/reconcile";
import { clientFromConnection, type AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError, AzureDevOpsAuthError, ConnectionFlagError } from "../auth/errors.js";
import { resolveConnection, type Connection, type Env } from "../auth/options.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import { GovernanceConfigError } from "../config/errors.js";
import { loadGovernancePolicy } from "../config/load.js";
import { parseScopeId } from "../config/scopes.js";
import type { GovernanceConfig } from "../config/types.js";
import { nodeAddress } from "../graph/ids.js";
import { readGovernance } from "../graph/reader.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import type { PolicyProvenance } from "../reconcile/origin.js";
import { REDACTED, redactChangeSets, SENSITIVE_TYPES } from "../reconcile/plan-part.js";
import { runReconcile, type WardenReconcileResult } from "../reconcile/runner.js";
import pkg from "../../package.json" with { type: "json" };

/** The engine a warden's records name. */
export const DRIFT_ENGINE = "warden" as const;
/** The read a warden answers: its own read of the organization, compared with the policy. */
export const DRIFT_READ = "live-read" as const;
/** The variables the reader takes its connection from, unless the kind's config names others. */
export const DEFAULT_TOKEN_ENV = "AZDO_TOKEN";
export const DEFAULT_ORG_ENV = "AZDO_ORG";

/** The policy files a member may hold, in the order they are tried after the kind's configured one. */
const POLICY_FILES = ["governance.yml", "governance.yaml", "governance.json", "governance.ts"];

/** What every record and the start line say produced them. */
export function driftEvidence(): DriftEvidence {
  return { tool: "azure-devops-warden", version: pkg.version, command: "reconcile --mode dry-run" };
}

/**
 * A planned change as attributes, in the drift record's direction (`before`
 * the declared value, `after` the live one): an update gives one per field
 * (`repo[#api].defaultBranch`), a create its declared value, a delete its
 * live one. Values of sensitive types and fields are redacted first, by the
 * rule `--plan-json` uses, and such an attribute carries no value.
 */
export function driftAttributes(entry: ChangeSetEntry): DriftAttribute[] {
  const [safe] = redactChangeSets([{ org: "org:x", entries: [entry] } as ChangeSet])[0].entries;
  const base = `${safe.resourceType}[#${safe.key}]`;
  const attr = (path: string, before: unknown, after: unknown): DriftAttribute =>
    SENSITIVE_TYPES.has(safe.resourceType) || before === REDACTED || after === REDACTED
      ? { path, sensitive: true }
      : { path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) };
  if (safe.kind === "update" && safe.fields?.length) return safe.fields.map((f) => attr(`${base}.${f.field}`, f.after, f.before));
  if (safe.kind === "delete") return [attr(base, undefined, safe.before)];
  return [attr(base, safe.after, undefined)];
}

export interface GovernanceDriftInput {
  member: string;
  /** RFC 3339, given to every record. */
  observedAt: string;
  /** The policy the run reconciled, for the nodes it declares. */
  policy: GovernanceConfig;
  /** Every change set the run diffed, one per cycle and scope; `org` is the scope id. */
  changeSets: readonly ChangeSet[];
  /** Cycles that failed before they could plan. */
  errored?: readonly CycleError[];
  /** Cycles the request budget skipped. */
  deferred?: DeferredWork;
  /** One node to read alone; its record is the only one. */
  resource?: string;
}

/** The node ids the graph reader draws for the policy, by organization. */
export function declaredNodes(policy: GovernanceConfig): Record<string, string[]> {
  return readGovernance(policy).groups.byStack;
}

/** Whether a failed scope covers a node: an organization scope covers every node of the organization, a project scope the project's nodes. */
function scopeCovers(scopeId: string, nodeId: string): boolean {
  const scope = parseScopeId(scopeId);
  if (scope === undefined) return false;
  const [kind, org, project] = nodeId.split("/");
  if (org !== scope.org) return false;
  if (scope.kind === "org") return true;
  return kind !== "org" && project === scope.project;
}

/**
 * The read as a start line and its records: every declared node in-sync,
 * drifted (each planned change under it an attribute) or not-observed (a cycle
 * errored in a scope that covers it, or the budget deferred one).
 */
export function governanceDrift(input: GovernanceDriftInput): { start: DriftStartLine; records: DriftRecord[] } {
  const evidence = driftEvidence();
  const base = { member: input.member, engine: DRIFT_ENGINE, node: null, observedAt: input.observedAt, read: DRIFT_READ, evidence };
  const declared = Object.values(declaredNodes(input.policy)).flat();

  const attributes = new Map<string, DriftAttribute[]>();
  for (const cs of input.changeSets) {
    for (const entry of cs.entries) {
      const address = nodeAddress(cs.org, entry);
      attributes.set(address, [...(attributes.get(address) ?? []), ...driftAttributes(entry)]);
    }
  }

  const deferred = input.deferred?.skippedCycles ?? [];
  const deferredWhy: DriftUnobserved | undefined = deferred.length
    ? { reason: "not-reached", detail: `deferred by the request budget: ${deferred.join(", ")}` }
    : undefined;
  const failures = (address: string): string[] =>
    (input.errored ?? []).filter((e) => scopeCovers(e.org, address)).map((e) => `${e.name} errored in ${e.stage} for ${e.org}: ${e.error}`);

  const addresses = [...new Set([...declared, ...attributes.keys()])].filter((a) => input.resource === undefined || a === input.resource);
  const records = addresses.map((address) => {
    const attrs = attributes.get(address);
    const failed = failures(address);
    const unobserved: DriftUnobserved | undefined = failed.length ? { reason: "read-failed", detail: failed.join("; ") } : deferredWhy;
    if (attrs) return driftRecord({ ...base, address, status: "drifted", attributes: attrs, ...(unobserved ? { attributesUnobserved: unobserved } : {}) });
    if (unobserved) return driftRecord({ ...base, address, status: "not-observed", unobserved });
    return driftRecord({ ...base, address, status: "in-sync" });
  });

  const start = driftStart({
    member: input.member,
    engine: DRIFT_ENGINE,
    read: DRIFT_READ,
    ...(input.resource !== undefined ? { resource: input.resource } : {}),
    at: input.observedAt,
    expected: input.resource !== undefined ? [input.resource] : declared,
    evidence,
  });
  return { start, records };
}

/** The stream for one read: start, the records, settle. */
export function driftLines(start: DriftStartLine, records: readonly DriftRecord[], at: string): DriftLine[] {
  const settled = driftSettle(start, records, at);
  return [start, ...settled.records.map(driftRecordLine), settled.line];
}

export interface ReadDriftInput {
  member: string;
  observedAt: string;
  /** The policy, already narrowed to the organization the client reads. */
  policy: GovernanceConfig;
  client: AzureDevOpsClient;
  /** The cycles to run. Default every registered cycle. */
  cycles?: readonly AnyCycle[];
  requestBudget?: number;
  provenance?: PolicyProvenance;
  resource?: string;
}

export interface ReadDriftResult {
  start: DriftStartLine;
  records: DriftRecord[];
  /** The dry run the records came from. */
  run: WardenReconcileResult;
}

/**
 * Run every cycle in dry-run and give the result as drift records. The run
 * writes nothing: the mode is `dry-run`, and a cycle's `fetchLive` only gets a
 * read-only client.
 */
export async function readDrift(input: ReadDriftInput): Promise<ReadDriftResult> {
  const run = await runReconcile({
    config: input.policy,
    client: input.client,
    cycles: input.cycles ?? Object.values(CYCLE_REGISTRY),
    mode: "dry-run",
    ...(input.requestBudget !== undefined ? { requestBudget: input.requestBudget } : {}),
    ...(input.provenance ? { provenance: input.provenance } : {}),
  });
  const { start, records } = governanceDrift({
    member: input.member,
    observedAt: input.observedAt,
    policy: input.policy,
    changeSets: run.changeSets,
    errored: run.errored,
    deferred: run.deferred,
    ...(input.resource !== undefined ? { resource: input.resource } : {}),
  });
  return { start, records, run };
}

/** The policy narrowed to the organization named, matched without case. Undefined when the policy does not declare it. */
export function narrowToOrganization(policy: GovernanceConfig, organization: string): GovernanceConfig | undefined {
  const key = Object.keys(policy.orgs ?? {}).find((n) => n.toLowerCase() === organization.toLowerCase());
  return key === undefined ? undefined : { orgs: { [key]: policy.orgs![key] } };
}

export interface ReadGovernanceDriftDeps {
  /** The environment the connection comes from. Default `process.env`. */
  env?: Env;
  /** Builds the client. Default {@link clientFromConnection}. */
  createClient?: (connection: Connection) => AzureDevOpsClient;
  /** The cycles to run. Default every registered cycle. */
  cycles?: readonly AnyCycle[];
}

type Refusal = "read-unsupported" | "resource-unsupported" | "no-drift-read";
const refuse = (code: Refusal, message: string): DriftReaderOutput => ({ refused: { code, message } });

const configString = (config: Record<string, unknown>, key: string): string | undefined => {
  const v = config[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

/** A client that remembers the first error that says the organization cannot be reached: a refused sign-in, or no answer at all. */
function watching(client: AzureDevOpsClient): { client: AzureDevOpsClient; unreachable: () => string | undefined } {
  let seen: string | undefined;
  const note = (err: unknown): never => {
    if (seen === undefined) {
      if (err instanceof AzureDevOpsAuthError) seen = err.message;
      else if (err instanceof AzureDevOpsApiError && err.status === undefined) seen = err.message;
    }
    throw err;
  };
  const wrap =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    (...a: A): Promise<R> =>
      fn(...a).catch(note);
  return {
    unreachable: () => seen,
    client: {
      organization: client.organization,
      get rateLimit() {
        return client.rateLimit;
      },
      request: wrap(client.request.bind(client)) as AzureDevOpsClient["request"],
      get: wrap(client.get.bind(client)) as AzureDevOpsClient["get"],
      send: wrap(client.send.bind(client)) as AzureDevOpsClient["send"],
      list: wrap(client.list.bind(client)) as AzureDevOpsClient["list"],
      projectId: wrap(client.projectId.bind(client)),
      repositoryId: wrap(client.repositoryId.bind(client)),
    },
  };
}

/**
 * Read a forge-governance member's drift. Never throws for a condition the
 * caller can act on: a read or stack it does not have, a missing connection
 * setting or credential, a policy that is absent or does not load, an
 * organization the policy does not declare, an organization that turns the
 * token away or cannot be reached, and a `--resource` the policy does not
 * declare are all refusals.
 *
 * The connection comes from the kind's `drift.config` and the environment:
 * `org` or `orgEnv` (default `AZDO_ORG`; with neither set, the policy's only
 * organization), `tokenEnv` (default `AZDO_TOKEN`), `auth` (`bearer` or `pat`)
 * and `requestBudget`.
 */
export async function readGovernanceDrift(input: DriftReaderInput, deps: ReadGovernanceDriftDeps = {}): Promise<DriftReaderOutput> {
  if (input.read !== undefined && input.read !== DRIFT_READ) {
    return refuse("read-unsupported", `azure-devops-warden answers the ${DRIFT_READ} read only (a reconcile dry run), not ${input.read}`);
  }
  if (input.stack !== undefined) return refuse("read-unsupported", "azure-devops-warden has no stacks; a governance member is read whole");

  const env = deps.env ?? process.env;
  const config = input.config ?? {};

  const dir = resolve(input.dir);
  const candidates = [configString(config, "file"), ...POLICY_FILES].filter((f): f is string => f !== undefined);
  const file = candidates.find((f) => existsSync(join(dir, f)));
  if (file === undefined) return refuse("no-drift-read", `${input.member} has no governance policy: ${dir} holds none of ${[...new Set(candidates)].join(", ")}`);
  let loaded;
  try {
    loaded = await loadGovernancePolicy(join(dir, file), "fold");
  } catch (err) {
    if (err instanceof GovernanceConfigError) return refuse("no-drift-read", `${input.member}'s policy does not load: ${err.message}`);
    throw err;
  }

  const onlyOrg = Object.keys(loaded.config.orgs ?? {});
  const orgEnv = configString(config, "orgEnv") ?? DEFAULT_ORG_ENV;
  let connection: Connection;
  try {
    const org = configString(config, "org") ?? (env[orgEnv]?.trim() ? undefined : onlyOrg.length === 1 ? onlyOrg[0] : undefined);
    connection = resolveConnection(
      {
        ...(org !== undefined ? { org } : { orgEnv }),
        tokenEnv: configString(config, "tokenEnv") ?? DEFAULT_TOKEN_ENV,
        ...(configString(config, "auth") !== undefined ? { auth: configString(config, "auth") } : {}),
        ...(config.requestBudget !== undefined ? { requestBudget: String(config.requestBudget) } : {}),
      },
      env,
    );
  } catch (err) {
    if (err instanceof ConnectionFlagError) return refuse("no-drift-read", `${err.message}; azure-devops-warden needs them to read ${input.member}'s drift`);
    throw err;
  }

  const policy = narrowToOrganization(loaded.config, connection.organization);
  if (policy === undefined) {
    return refuse("no-drift-read", `${input.member}'s policy declares no organization named '${connection.organization}' (it declares ${onlyOrg.length > 0 ? onlyOrg.join(", ") : "none"})`);
  }
  if (input.resource !== undefined && !Object.values(declaredNodes(policy)).flat().includes(input.resource)) {
    return refuse("no-drift-read", `${input.member}'s policy declares no ${input.resource} in ${connection.organization}`);
  }

  const watched = watching((deps.createClient ?? clientFromConnection)(connection));
  const { start, records, run } = await readDrift({
    member: input.member,
    observedAt: input.observedAt,
    policy,
    client: watched.client,
    ...(deps.cycles ? { cycles: deps.cycles } : {}),
    requestBudget: connection.requestBudget,
    ...(loaded.provenance ? { provenance: loaded.provenance } : {}),
    ...(input.resource !== undefined ? { resource: input.resource } : {}),
  });
  const unreachable = watched.unreachable();
  if (unreachable !== undefined && run.cycles.length === 0) {
    return refuse("no-drift-read", `${connection.organization} could not be read for ${input.member}: ${unreachable}`);
  }
  return { lines: driftLines(start, records, input.observedAt) };
}
