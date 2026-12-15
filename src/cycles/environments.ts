/**
 * The `environments` cycle: pipeline environments and the checks on them.
 *
 *   GET    {project}/_apis/distributedtask/environments                       list (GA)
 *   POST   {project}/_apis/distributedtask/environments                       create, body { name, description }
 *   PATCH  {project}/_apis/distributedtask/environments/{id}                  name, description
 *   DELETE {project}/_apis/distributedtask/environments/{id}
 *
 *   GET    {project}/_apis/pipelines/checks/configurations                    resourceType, resourceId, $expand=settings (a preview API)
 *   POST   {project}/_apis/pipelines/checks/configurations                    create
 *   PATCH  {project}/_apis/pipelines/checks/configurations/{id}               update
 *   DELETE {project}/_apis/pipelines/checks/configurations/{id}
 *
 * A check has no name, so the cycle keys it on what identifies it:
 *
 *   approval          an environment has one approval check
 *   business-hours    one Task Check that runs the `evaluateBusinessHours` definition
 *   task:<name>       a Task Check the policy gives in full, by its `displayName`
 *
 * A live check of any other kind is reported as unmanaged, never changed and
 * never deleted, unless a declared task check has its `displayName`.
 */

import type { ChangeSetEntry } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { projectPath, type AzureDevOpsClient } from "../auth/client.js";
import type { ApprovalCheckConfig, BusinessHoursCheckConfig, EnvironmentChecksConfig, EnvironmentConfig, TaskCheckConfig } from "../config/types.js";
import { declaredFieldChanges, defineCycle, diffNamed, isNotFound, policyFieldPath } from "./_shared.js";
import { environmentsPath, listEnvironments, noteEnvironments, environmentId, type ApiEnvironment } from "./_environments.js";
import { identityNames, resolveIdentities, writableIdentityNames, type Identity } from "./_identities.js";

/** The check types the reference documents, by id. */
export const APPROVAL_TYPE = { id: "8c6f20a7-a545-4486-9777-f762fafe0d4d", name: "Approval" } as const;
export const TASK_CHECK_TYPE = { id: "fe1de3ee-a436-41b4-bb20-f6eb4cb879a7", name: "Task Check" } as const;
/** The one task check definition the reference documents. */
export const BUSINESS_HOURS_DEFINITION = { id: "445fde2f-6c39-441c-807f-8a59ff2e075f", name: "evaluateBusinessHours", version: "0.0.1" } as const;
const BUSINESS_HOURS_DISPLAY_NAME = "Business Hours";

const checksPath = (project: string): string => projectPath(project, "_apis/pipelines/checks/configurations");

type Kind = "approval" | "business-hours" | "task";

const FIELDS: Record<Kind, string[]> = {
  approval: ["approvers", "minRequiredApprovers", "instructions", "executionOrder", "timeout"],
  "business-hours": ["businessDays", "timeZone", "startTime", "endTime", "timeout", "retryInterval"],
  task: ["definitionRef", "inputs", "retryInterval", "timeout"],
};

/**
 * A declared check, as the cycle compares it. `env`, `kind`, `index` and
 * `source` ride along and are never compared. `desiredCheck` makes them
 * non-enumerable, so a create's plan lines and the plan JSON, which list an
 * entry's own fields, carry only the declared ones.
 */
interface DesiredCheck {
  kind: Kind;
  env: string;
  /** Position under `checks.tasks`, for a task check. */
  index?: number;
  /** The policy object the fields came from, which keys the approver ids resolved on read. */
  source?: object;
  [field: string]: unknown;
}

function desiredCheck(meta: { kind: Kind; env: string; index?: number; source?: object }, fields: Record<string, unknown>): DesiredCheck {
  const out = { ...fields } as DesiredCheck;
  for (const [k, v] of Object.entries(meta)) if (v !== undefined) Object.defineProperty(out, k, { value: v, enumerable: false });
  return out;
}

interface DesiredEnvironment {
  description?: string;
  /** Present when the policy declares `checks`: the cycle then reconciles every check of the environment. */
  checks?: DesiredCheck[];
}

/** A live check, with the fields the cycle compares. `id` and `settings` ride along for the write. */
interface LiveCheck {
  id: number;
  env: string;
  kind: Kind;
  timeout?: number;
  settings: Record<string, unknown>;
  [field: string]: unknown;
}

interface LiveEnvironment {
  id: number;
  name: string;
  description?: string;
  /** Checks of a kind the cycle manages, keyed `approval`, `business-hours`, `task:<name>`. Read only for a declared environment that declares `checks`. */
  checks: Map<string, LiveCheck>;
  warnings: string[];
}

interface ApiCheck {
  id: number;
  type?: { id?: string; name?: string };
  timeout?: number;
  settings?: Record<string, unknown>;
}

interface ApiApprover {
  id?: string;
  displayName?: string | null;
}

const asObj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The approvers the cycle resolved on read, keyed by the policy object they came from. */
const resolvedApprovers = new WeakMap<object, Identity[]>();

function present<T extends object>(from: T, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if ((from as Record<string, unknown>)[k] !== undefined) out[k] = (from as Record<string, unknown>)[k];
  return out;
}

function sortedNames(names: readonly string[]): string[] {
  return [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

export const environmentsCycle = defineCycle({
  name: "environments",
  verb: "policy-guardrail",
  scopeKind: "project",
  ownedTypes: ["environment", "environment-check"],

  buildDesired(scope) {
    const envs = scope.config.environments;
    if (envs === undefined) return undefined;
    const out: Record<string, DesiredEnvironment> = {};
    for (const [name, e] of Object.entries(envs as Record<string, EnvironmentConfig>)) {
      const d: DesiredEnvironment = { description: e.description };
      if (e.checks !== undefined) {
        const checks: DesiredCheck[] = [];
        const a = e.checks.approval;
        if (a !== undefined) {
          const src: ApprovalCheckConfig = { ...a };
          checks.push(desiredCheck({ kind: "approval", env: name, source: src }, { ...present(src, FIELDS.approval), ...(src.approvers ? { approvers: sortedNames(src.approvers) } : {}) }));
        }
        const b = e.checks.businessHours;
        if (b !== undefined) {
          const src: BusinessHoursCheckConfig = { ...b };
          checks.push(desiredCheck({ kind: "business-hours", env: name, source: src }, present(src, FIELDS["business-hours"])));
        }
        (e.checks.tasks ?? []).forEach((t: TaskCheckConfig, index) => {
          checks.push(desiredCheck({ kind: "task", env: name, index, source: t }, { displayName: t.displayName, ...present(t, FIELDS.task) }));
        });
        d.checks = checks;
      }
      out[name] = d;
    }
    return out;
  },

  /** Environments and their checks, the two types the diff writes entries for. */
  declaredObjects: (desired) => Object.values(desired).reduce((n, e) => n + 1 + (e.checks?.length ?? 0), 0),

  async fetchLive({ client, scope, budget }, desired): Promise<Map<string, LiveEnvironment>> {
    let envs: ApiEnvironment[];
    try {
      envs = await listEnvironments(client, scope.project, budget);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (scope.previously !== undefined) {
        try {
          envs = await listEnvironments(client, scope.previously, budget);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          envs = [];
        }
      } else if (scope.config.create === true) {
        envs = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", "_apis/distributedtask/environments");
      }
    }
    noteEnvironments(client, scope.project, envs);
    const live = new Map<string, LiveEnvironment>();
    for (const e of envs) live.set(e.name, { id: e.id, name: e.name, description: e.description, checks: new Map(), warnings: [] });

    const byLower = new Map([...live].map(([n, e]) => [n.toLowerCase(), e]));
    for (const [name, d] of Object.entries(desired)) {
      if (d.checks === undefined) continue;
      // Approver names resolve to ids once, here, for an environment that exists and one that is yet to be created, so an unknown name stops the run before any write.
      const approval = d.checks.find((c) => c.kind === "approval");
      if (approval?.approvers !== undefined) {
        const src = approval.source as ApprovalCheckConfig;
        const resolved = await resolveIdentities(client, src.approvers ?? [], budget);
        resolvedApprovers.set(src, (src.approvers ?? []).map((n) => resolved.get(n.toLowerCase())!));
      }
      const env = byLower.get(name.toLowerCase());
      if (!env) continue;
      await readChecks(client, scope.project, env, d.checks, budget);
    }
    return live;
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const warnings: string[] = [];
    const envDesired = Object.fromEntries(Object.entries(desired).map(([n, d]) => [n, { description: d.description }]));
    const envCount = diffNamed({
      resourceType: "environment",
      desired: envDesired,
      live,
      compareFields: (d, l) => declaredFieldChanges(d, l, ["description"]),
      ctx,
      out: entries,
    });

    const liveByLower = new Map([...live].map(([n, e]) => [n.toLowerCase(), e]));
    let checkCount = 0;
    for (const [env, d] of Object.entries(desired)) {
      if (d.checks === undefined) continue;
      const liveEnv = liveByLower.get(env.toLowerCase());
      const wanted: Record<string, DesiredCheck> = {};
      for (const c of d.checks) wanted[keyOf(c)] = c;
      const liveChecks = liveEnv?.checks ?? new Map<string, LiveCheck>();
      checkCount += liveChecks.size;
      diffNamed({
        resourceType: "environment-check",
        desired: wanted,
        live: liveChecks,
        keyPrefix: `${env}/`,
        compareFields: (dc, lc) => declaredFieldChanges(dc, lc, FIELDS[dc.kind]),
        ctx,
        out: entries,
      });
      for (const w of liveEnv?.warnings ?? []) warnings.push(`environment ${env}: ${w}`);
    }
    return { entries, managedCounts: { environment: envCount, "environment-check": checkCount }, warnings };
  },

  async apply({ client, scope, budget }, entry) {
    if (entry.resourceType === "environment") return applyEnvironment(client, scope.project, entry, budget);
    return applyCheck(client, scope.project, entry, budget);
  },

  writeArea: (entry) => (entry.resourceType === "environment-check" ? "checkConfigurations" : "environments"),

  fieldPath(scope, entry, field) {
    if (entry.resourceType === "environment") return policyFieldPath(scope, "environments", entry.key, field);
    const c = (entry.after ?? entry.before) as DesiredCheck | LiveCheck;
    if (c.kind === "approval") return policyFieldPath(scope, "environments", c.env, "checks", "approval", field);
    if (c.kind === "business-hours") return policyFieldPath(scope, "environments", c.env, "checks", "businessHours", field);
    const index = (c as DesiredCheck).index;
    return index === undefined ? undefined : policyFieldPath(scope, "environments", c.env, "checks", "tasks", index, field);
  },

  dump: (ctx) => dumpEnvironments(ctx.client, ctx.scope.project, ctx.budget),
});

const keyOf = (c: DesiredCheck): string => (c.kind === "task" ? `task:${String(c.displayName)}` : c.kind);

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function readChecks(client: AzureDevOpsClient, project: string, env: LiveEnvironment, wanted: DesiredCheck[], budget: Parameters<AzureDevOpsClient["get"]>[2]): Promise<void> {
  const approval = wanted.find((c) => c.kind === "approval");
  // The approver ids were resolved by fetchLive and ride with the policy object.
  let byId = new Map<string, string>();
  if (approval?.approvers !== undefined) {
    const src = approval.source as ApprovalCheckConfig;
    const ids = resolvedApprovers.get(src) ?? [];
    byId = new Map((src.approvers ?? []).map((n, i) => [ids[i].id, n]));
  }
  const taskNames = new Set(wanted.filter((c) => c.kind === "task").map((c) => String(c.displayName).toLowerCase()));

  const rows = await client.list<ApiCheck>("checkConfigurations", checksPath(project), budget, {
    query: { resourceType: "environment", resourceId: String(env.id), $expand: "settings" },
  });
  const seen = new Set<string>();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const settings = asObj(row.settings);
    const typeId = row.type?.id?.toLowerCase();
    let key: string | undefined;
    let kind: Kind | undefined;
    if (typeId === APPROVAL_TYPE.id) {
      kind = "approval";
      key = "approval";
    } else if (typeId === TASK_CHECK_TYPE.id) {
      const name = typeof settings.displayName === "string" ? settings.displayName : undefined;
      if (name !== undefined && taskNames.has(name.toLowerCase())) {
        kind = "task";
        key = `task:${name}`;
      } else if (asObj(settings.definitionRef).name === BUSINESS_HOURS_DEFINITION.name) {
        kind = "business-hours";
        key = "business-hours";
      } else {
        env.warnings.push(`task check '${name ?? "unnamed"}' is not declared under checks.tasks and is left as it is`);
        continue;
      }
    } else {
      env.warnings.push(`check '${row.type?.name ?? "unknown type"}' is of a type the warden does not manage and is left as it is`);
      continue;
    }
    if (seen.has(key.toLowerCase())) {
      env.warnings.push(`more than one ${kind} check is configured; only the first is managed`);
      continue;
    }
    seen.add(key.toLowerCase());
    const live: LiveCheck = { id: row.id, env: env.name, kind, timeout: row.timeout, settings };
    if (kind === "approval") await fillApproval(client, live, byId, approval !== undefined && approval.approvers !== undefined, budget);
    else if (kind === "business-hours") fillBusinessHours(live);
    else fillTask(live);
    env.checks.set(key, live);
  }
}

async function fillApproval(client: AzureDevOpsClient, live: LiveCheck, byId: Map<string, string>, wantNames: boolean, budget: Parameters<AzureDevOpsClient["get"]>[2]): Promise<void> {
  const s = live.settings;
  live.minRequiredApprovers = s.minRequiredApprovers;
  live.instructions = s.instructions;
  live.executionOrder = s.executionOrder;
  if (!wantNames) return;
  const approvers = (Array.isArray(s.approvers) ? s.approvers : []).map((a) => asObj(a) as ApiApprover);
  const unknown = approvers.map((a) => a.id).filter((id): id is string => typeof id === "string" && !byId.has(id));
  const names = await identityNames(client, unknown, budget);
  live.approvers = sortedNames(approvers.map((a) => (a.id !== undefined ? (byId.get(a.id) ?? names.get(a.id) ?? a.displayName ?? "an identity the service did not name") : "an identity the service did not name")));
}

function fillBusinessHours(live: LiveCheck): void {
  const s = live.settings;
  const inputs = asObj(s.inputs);
  live.businessDays = typeof inputs.businessDays === "string" ? inputs.businessDays.split(",").map((d) => d.trim()).filter((d) => d !== "") : undefined;
  live.timeZone = inputs.timeZone;
  live.startTime = inputs.startTime;
  live.endTime = inputs.endTime;
  live.retryInterval = s.retryInterval;
}

function fillTask(live: LiveCheck): void {
  const s = live.settings;
  live.displayName = s.displayName;
  live.definitionRef = s.definitionRef;
  live.inputs = s.inputs;
  live.retryInterval = s.retryInterval;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

async function applyEnvironment(client: AzureDevOpsClient, project: string, entry: ChangeSetEntry, budget: Parameters<AzureDevOpsClient["get"]>[2]): Promise<void> {
  const base = environmentsPath(project);
  if (entry.kind === "create") {
    const after = entry.after as { description?: string };
    await client.send("POST", "environments", base, { name: entry.key, ...(after.description !== undefined ? { description: after.description } : {}) }, budget);
  } else if (entry.kind === "update") {
    const before = entry.before as LiveEnvironment;
    const body: Record<string, unknown> = { name: before.name };
    for (const f of entry.fields ?? []) body[f.field] = f.after;
    await client.send("PATCH", "environments", `${base}/${before.id}`, body, budget);
  } else if (entry.kind === "delete") {
    await client.send("DELETE", "environments", `${base}/${(entry.before as LiveEnvironment).id}`, undefined, budget);
  }
}

/** The settings and timeout a check's declared `fields` write, on top of `current` settings when updating. */
async function settingsFor(
  client: AzureDevOpsClient,
  kind: Kind,
  fields: Record<string, unknown>,
  source: object | undefined,
  current: Record<string, unknown>,
  budget: Parameters<AzureDevOpsClient["get"]>[2],
): Promise<Record<string, unknown>> {
  const settings: Record<string, unknown> = { ...current };
  if (kind === "approval") {
    if ("approvers" in fields) {
      const names = (source as ApprovalCheckConfig | undefined)?.approvers ?? (fields.approvers as string[]);
      let ids = source ? resolvedApprovers.get(source) : undefined;
      if (!ids) {
        const resolved = await resolveIdentities(client, names, budget);
        ids = names.map((n) => resolved.get(n.toLowerCase())!);
      }
      settings.approvers = ids.map((i) => ({ displayName: null, id: i.id }));
    }
    for (const k of ["minRequiredApprovers", "instructions", "executionOrder"]) if (k in fields) settings[k] = fields[k];
  } else if (kind === "business-hours") {
    settings.displayName ??= BUSINESS_HOURS_DISPLAY_NAME;
    settings.definitionRef ??= { ...BUSINESS_HOURS_DEFINITION };
    const inputs = { ...asObj(settings.inputs) };
    if ("businessDays" in fields) inputs.businessDays = (fields.businessDays as string[]).join(",");
    for (const k of ["timeZone", "startTime", "endTime"]) if (k in fields) inputs[k] = fields[k];
    settings.inputs = inputs;
    if ("retryInterval" in fields) settings.retryInterval = fields.retryInterval;
  } else {
    if ("displayName" in fields) settings.displayName = fields.displayName;
    for (const k of ["definitionRef", "inputs", "retryInterval"]) if (k in fields) settings[k] = fields[k];
  }
  return settings;
}

async function applyCheck(client: AzureDevOpsClient, project: string, entry: ChangeSetEntry, budget: Parameters<AzureDevOpsClient["get"]>[2]): Promise<void> {
  const base = checksPath(project);
  if (entry.kind === "delete") {
    await client.send("DELETE", "checkConfigurations", `${base}/${(entry.before as LiveCheck).id}`, undefined, budget);
    return;
  }
  const typeOf = (kind: Kind) => (kind === "approval" ? APPROVAL_TYPE : TASK_CHECK_TYPE);
  if (entry.kind === "create") {
    const after = entry.after as DesiredCheck;
    const fields = present(after, [...FIELDS[after.kind], "displayName"]);
    const settings = await settingsFor(client, after.kind, fields, after.source, {}, budget);
    const envId = await environmentId(client, project, after.env, budget);
    const body: Record<string, unknown> = {
      type: { ...typeOf(after.kind) },
      resource: { type: "environment", id: String(envId), name: after.env },
      settings,
    };
    if (after.timeout !== undefined) body.timeout = after.timeout;
    await client.send("POST", "checkConfigurations", base, body, budget);
    return;
  }
  const before = entry.before as LiveCheck;
  const after = entry.after as DesiredCheck;
  const changed = Object.fromEntries((entry.fields ?? []).map((f) => [f.field, f.after]));
  const settings = await settingsFor(client, before.kind, changed, after.source, before.settings, budget);
  const envId = await environmentId(client, project, before.env, budget);
  const body: Record<string, unknown> = {
    type: { ...typeOf(before.kind) },
    resource: { type: "environment", id: String(envId), name: before.env },
    settings,
  };
  const timeout = "timeout" in changed ? changed.timeout : before.timeout;
  if (timeout !== undefined) body.timeout = timeout;
  await client.send("PATCH", "checkConfigurations", `${base}/${before.id}`, body, budget);
}

// ---------------------------------------------------------------------------
// Dump
// ---------------------------------------------------------------------------

const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number";

/**
 * Every environment of the project with its description and the checks the
 * cycle manages, written so the next reconcile classifies each the same way:
 * the first approval check, the first business hours check, and each other
 * task check by its `displayName`. Approvers are written by a name that
 * resolves back to them. A check that cannot be written so is left out and
 * named in a note: a second approval or business hours check, task checks
 * that share a name, a task check with no name or with a definition or inputs
 * the policy cannot hold, an approver with no such name, and a check of
 * another type.
 */
async function dumpEnvironments(client: AzureDevOpsClient, project: string, budget: Parameters<AzureDevOpsClient["get"]>[2]): Promise<{ config: { environments?: Record<string, EnvironmentConfig> }; notes: string[] }> {
  const notes: string[] = [];
  const out: Record<string, EnvironmentConfig> = {};
  for (const e of await listEnvironments(client, project, budget)) {
    const env: EnvironmentConfig = {};
    if (isString(e.description) && e.description !== "") env.description = e.description;
    out[e.name] = env;
    const rows = await client.list<ApiCheck>("checkConfigurations", checksPath(project), budget, {
      query: { resourceType: "environment", resourceId: String(e.id), $expand: "settings" },
    });
    const left = (what: string) => notes.push(`environment ${e.name}: ${what}`);
    let approval: ApiCheck | undefined;
    let hours: ApiCheck | undefined;
    const tasks = new Map<string, ApiCheck[]>();
    for (const row of [...rows].sort((a, b) => a.id - b.id)) {
      const settings = asObj(row.settings);
      const typeId = row.type?.id?.toLowerCase();
      if (typeId === APPROVAL_TYPE.id) {
        if (approval) left("a second approval check is not written; reconcile manages only the first");
        else approval = row;
      } else if (typeId === TASK_CHECK_TYPE.id) {
        if (asObj(settings.definitionRef).name === BUSINESS_HOURS_DEFINITION.name) {
          if (hours) left("a second business hours check is not written; reconcile manages only the first");
          else hours = row;
        } else if (!isString(settings.displayName) || settings.displayName === "") {
          left("a task check with no displayName is not written; the policy keys a task check on its name");
        } else {
          const key = settings.displayName.toLowerCase();
          tasks.set(key, [...(tasks.get(key) ?? []), row]);
        }
      } else {
        left(`check '${row.type?.name ?? "unknown type"}' is of a type the warden does not manage`);
      }
    }

    const checks: EnvironmentChecksConfig = {};
    if (approval) {
      const s = asObj(approval.settings);
      const ids = (Array.isArray(s.approvers) ? s.approvers : []).map((a) => asObj(a).id).filter(isString);
      const names = await writableIdentityNames(client, ids, budget);
      const missing = ids.filter((id) => !names.has(id));
      if (missing.length > 0) {
        left(`the approval check is not written: ${missing.length} approver${missing.length > 1 ? "s have" : " has"} no name that resolves to ${missing.length > 1 ? "them" : "it"} alone`);
      } else {
        const a: ApprovalCheckConfig = { approvers: sortedNames(ids.map((id) => names.get(id)!)) };
        if (isNumber(s.minRequiredApprovers)) a.minRequiredApprovers = s.minRequiredApprovers;
        if (isString(s.instructions)) a.instructions = s.instructions;
        if (isString(s.executionOrder)) a.executionOrder = s.executionOrder;
        if (isNumber(approval.timeout)) a.timeout = approval.timeout;
        checks.approval = a;
      }
    }
    if (hours) {
      const live: LiveCheck = { id: hours.id, env: e.name, kind: "business-hours", timeout: hours.timeout, settings: asObj(hours.settings) };
      fillBusinessHours(live);
      const b: BusinessHoursCheckConfig = {};
      if (Array.isArray(live.businessDays)) b.businessDays = live.businessDays as string[];
      if (isString(live.timeZone)) b.timeZone = live.timeZone;
      if (isString(live.startTime)) b.startTime = live.startTime;
      if (isString(live.endTime)) b.endTime = live.endTime;
      if (isNumber(live.timeout)) b.timeout = live.timeout;
      if (isNumber(live.retryInterval)) b.retryInterval = live.retryInterval;
      checks.businessHours = b;
    }
    const written: TaskCheckConfig[] = [];
    for (const same of tasks.values()) {
      const name = String(asObj(same[0].settings).displayName);
      if (same.length > 1) {
        left(`${same.length} task checks are named '${name}'; none is written, since the policy keys a task check on its name`);
        continue;
      }
      const s = asObj(same[0].settings);
      const ref = asObj(s.definitionRef);
      const inputs = asObj(s.inputs);
      const refOk = Object.entries(ref).every(([k, v]) => ["id", "name", "version"].includes(k) && isString(v));
      const inputsOk = Object.values(inputs).every(isString);
      if (!refOk || !inputsOk) {
        left(`task check '${name}' is not written: its ${refOk ? "inputs are" : "definitionRef is"} not all strings under the names the policy holds`);
        continue;
      }
      const t: TaskCheckConfig = { displayName: name };
      if (s.definitionRef !== undefined) t.definitionRef = ref as TaskCheckConfig["definitionRef"];
      if (s.inputs !== undefined) t.inputs = inputs as Record<string, string>;
      if (isNumber(s.retryInterval)) t.retryInterval = s.retryInterval;
      if (isNumber(same[0].timeout)) t.timeout = same[0].timeout;
      written.push(t);
    }
    if (written.length > 0) checks.tasks = written.sort((a, b) => a.displayName!.toLowerCase().localeCompare(b.displayName!.toLowerCase()));
    if (Object.keys(checks).length > 0) env.checks = checks;
  }
  return { config: Object.keys(out).length === 0 ? {} : { environments: out }, notes };
}
