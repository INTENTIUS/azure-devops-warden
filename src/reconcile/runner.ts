/**
 * azure-devops-warden's reconcile runner, over chant's `runReconcile`.
 *
 * For each cycle, in the order given:
 *
 *   1. Resolve the policy's scopes (`org:{org}`, `project:{org}/{project}`) and
 *      keep those of the cycle's kind whose `buildDesired` returns a section.
 *      A cycle no scope declares is skipped without a request.
 *   2. Hand the cycle and those scopes to chant's `runReconcile`, which runs
 *      fetchLive, buildDesired, diff and the guardrails once per scope, and in
 *      an apply writes each entry. A scope that fails is recorded and the
 *      other scopes carry on.
 *   3. Carry the request budget that is left into the next cycle, so the
 *      whole run shares one budget, as `--request-budget` says.
 *
 * What the runner adds to each cycle:
 *
 *   - `fetchLive` gets a read-only client (`read-only.ts`).
 *   - Deletes are gated on the scope organization's `owned` list and the
 *     cycle's `ownedTypes`; a delete of any other type is dropped from the
 *     change set, so it appears in no change.
 *   - The removal cap is chant's `removalDeltaCap`, per type, over the live
 *     counts the cycle's diff returns (`ChangeSet.managedCounts`).
 *   - Every entry carries the cycle's governance verb.
 *   - Plan lines name scope, cycle, object and field, with the origin of each
 *     value when the policy was folded.
 */

import {
  runGuardrailChecks,
  removalDeltaCap,
  runReconcile as coreRunReconcile,
  type ChangeSet,
  type CycleError,
  type CycleResult,
  type DeferredWork,
  type Cycle as CoreCycle,
} from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";
import { DEFAULT_REQUEST_BUDGET } from "../auth/options.js";
import { GovernanceConfigError } from "../config/errors.js";
import type { GovernanceConfig } from "../config/types.js";
import { resolveScopes, type Scope } from "../config/scopes.js";
import type { AnyCycle } from "./cycle.js";
import type { PolicyProvenance } from "./origin.js";
import { entryLines, type PlanLine } from "./plan.js";
import { readOnlyClient } from "./read-only.js";

export type { CycleError, DeferredWork } from "@intentius/chant/reconcile";

export interface RunReconcileOptions {
  config: GovernanceConfig;
  client: AzureDevOpsClient;
  cycles: readonly AnyCycle[];
  /** `dry-run` (the default) plans; `apply` writes the entries of every cycle whose guardrails pass. */
  mode?: "dry-run" | "apply";
  /** Apply a plan the removal cap blocked. */
  allowGuardrailOverride?: boolean;
  /** The removal cap's fraction, in (0, 1]. chant's default, 0.25, when absent. */
  removalCapFraction?: number;
  /** The most requests the whole run may send. Default 1000. */
  requestBudget?: number;
  /** From a folded `.ts` policy: each plan line then names the origin of its value. */
  provenance?: PolicyProvenance;
}

/** One cycle in one scope. chant's result, with the scope's kind and the plan as lines. */
export interface WardenCycleResult extends CycleResult {
  scopeKind: Scope["kind"];
  /** How many objects the policy declares in this scope for this cycle (`AzureDevOpsCycle.declaredObjects`). */
  declared: number;
  lines: PlanLine[];
  /** What the cycle reports and does not change, such as a public project. Printed as `warning:` lines. */
  warnings: string[];
  /** Policy mistakes in single objects that the cycle left out of its plan. Printed as `error:` lines; any one makes the run exit 2. */
  errors?: string[];
}

export interface WardenReconcileResult {
  mode: "dry-run" | "apply";
  /** True when no cycle errored and the budget reached every scope. Guardrail blocks and failed changes do not clear it. */
  completed: boolean;
  /** One per cycle and scope that ran, in run order. */
  cycles: WardenCycleResult[];
  /** fetchLive or buildDesired failures, one per cycle and scope. */
  errored: CycleError[];
  /** Work the request budget did not reach. */
  deferred: DeferredWork;
  budgetRemaining: number;
  /** The change set of each entry in `cycles`, same order. */
  changeSets: ChangeSet[];
  /** Cycles that ran in no scope, because no scope of their kind declares their section. */
  notDeclared: string[];
  /** Policy mistakes only the live state shows, such as a field declared on a hosted agent pool. Any one makes the run exit 2. */
  policyErrors: string[];
}

interface Declared {
  scope: Scope;
  desired: unknown;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The `owned` list of the organization a scope belongs to. */
function ownedIn(config: GovernanceConfig, scope: Scope): readonly string[] {
  return config.orgs?.[scope.org]?.owned ?? [];
}

export async function runReconcile(opts: RunReconcileOptions): Promise<WardenReconcileResult> {
  const mode = opts.mode ?? "dry-run";
  const scopes = resolveScopes(opts.config);
  const out: WardenReconcileResult = {
    mode,
    completed: true,
    cycles: [],
    errored: [],
    deferred: { skippedCycles: [], skippedEntries: [] },
    budgetRemaining: opts.requestBudget ?? DEFAULT_REQUEST_BUDGET,
    changeSets: [],
    notDeclared: [],
    policyErrors: [],
  };

  for (const cycle of opts.cycles) {
    const declared = new Map<string, Declared>();
    for (const scope of scopes) {
      if (scope.kind !== cycle.scopeKind) continue;
      let desired: unknown;
      try {
        desired = cycle.buildDesired(scope);
      } catch (err) {
        out.errored.push({ name: cycle.name, org: scope.id, stage: "buildDesired", error: errMsg(err) });
        continue;
      }
      if (desired !== undefined) declared.set(scope.id, { scope, desired });
    }
    if (declared.size === 0) {
      if (!out.errored.some((e) => e.name === cycle.name)) out.notDeclared.push(cycle.name);
      continue;
    }

    const changeSets: ChangeSet[] = [];
    const warned: string[][] = [];
    const objectErrors: string[][] = [];
    const at = (scopeId: string): Declared => declared.get(scopeId)!;
    const core: CoreCycle<AzureDevOpsClient, Declared, unknown> = {
      name: cycle.name,
      verb: cycle.verb,
      fetchLive: (client, scopeId, _s, budget) => {
        const { scope, desired } = at(scopeId);
        return cycle.fetchLive({ client: readOnlyClient(client, cycle.name, cycle.readsByPost), scope, budget }, desired).catch((err: unknown) => {
          if (err instanceof GovernanceConfigError) out.policyErrors.push(err.message);
          throw err;
        });
      },
      buildDesired: (d) => d,
      apply: (client, entry, scopeId, _s, budget) => cycle.apply({ client, scope: at(scopeId).scope, budget }, entry),
    };

    const result = await coreRunReconcile<AzureDevOpsClient, Declared, unknown>({
      scopes: Object.fromEntries(declared),
      client: opts.client,
      cycles: [core],
      mode,
      diff: (scopeId, d, live) => {
        const owned = ownedIn(opts.config, d.scope);
        const isOwned = (type: string): boolean => owned.includes(type) && (cycle.ownedTypes as readonly string[]).includes(type);
        const { entries, managedCounts, warnings, errors } = cycle.diff(d.desired, live, { scope: d.scope, isOwned });
        warned.push(warnings ?? []);
        objectErrors.push(errors ?? []);
        for (const e of errors ?? []) out.policyErrors.push(`${scopeId} ${cycle.name}: ${e}`);
        const cs: ChangeSet = {
          org: scopeId,
          entries: entries.filter((e) => e.kind !== "delete" || isOwned(e.resourceType)),
          managedCounts,
        };
        changeSets.push(cs);
        return cs;
      },
      guardrails: (cs) => runGuardrailChecks(cs, [(resolved) => removalDeltaCap(resolved, { maxFraction: opts.removalCapFraction })]),
      allowGuardrailOverride: opts.allowGuardrailOverride,
      requestBudget: out.budgetRemaining,
    });

    // chant pushes one result per diff call, in order, so the k-th change set is the k-th result's.
    result.cycles.forEach((cr, i) => {
      const cs = changeSets[i];
      const { scope } = at(cr.org);
      const lines = cs.entries.flatMap((e) =>
        entryLines(scope.id, cycle.name, e, (field) => cycle.fieldPath(scope, e, field), opts.provenance),
      );
      const desired = at(cr.org).desired;
      const declaredCount = cycle.declaredObjects ? cycle.declaredObjects(desired) : Object.keys((desired ?? {}) as object).length;
      out.cycles.push({ ...cr, scopeKind: scope.kind, declared: declaredCount, lines, warnings: warned[i] ?? [], errors: objectErrors[i] ?? [] });
      out.changeSets.push(cs);
    });
    out.errored.push(...result.errored);
    out.deferred.skippedCycles.push(...result.deferred.skippedCycles);
    out.deferred.skippedEntries.push(...result.deferred.skippedEntries);
    out.budgetRemaining = result.budgetRemaining;
  }

  out.completed = out.errored.length === 0 && out.deferred.skippedCycles.length === 0 && out.deferred.skippedEntries.length === 0;
  return out;
}
