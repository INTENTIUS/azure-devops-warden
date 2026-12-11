/**
 * The contract every azure-devops-warden cycle meets.
 *
 * A cycle reconciles one slice of the policy in one kind of scope: an
 * organization (`org:acme`) or a declared project (`project:acme/Platform`).
 * The runner (`runner.ts`) hands each cycle to chant's `runReconcile` once per
 * scope that declares the cycle's section, so a cycle never sees a scope of
 * the other kind and never runs where its section is absent.
 *
 * The four steps, in the order the runner calls them:
 *
 *   buildDesired(scope)          the section of the policy this cycle reads in
 *                                that scope, or undefined when the scope does
 *                                not declare it. Pure; no request.
 *   fetchLive(ctx, desired)      read the live state the desired slice names.
 *                                `ctx.client` only sends GET (and the POSTs the
 *                                cycle lists in `readsByPost`), in a dry run
 *                                and in an apply alike.
 *   diff(desired, live, ctx)     the change entries and the live count of each
 *                                deletable type. Pure. A field absent from
 *                                `desired` is never compared.
 *   apply(ctx, entry)            write one entry. Called only in an apply, only
 *                                when the guardrails passed or were overridden.
 *
 * The runner adds what every cycle shares: scope selection, the `owned` gate
 * on deletes, the removal cap, the request budget, the governance verb on
 * every entry, and plan lines with the origin of each value.
 */

import type { ChangeSetEntry, RateBudget } from "@intentius/chant/reconcile";
import type { GovernanceVerb } from "@intentius/chant/governance";
import type { AzureDevOpsClient } from "../auth/client.js";
import type { AreaKey } from "../auth/api-versions.js";
import type { OwnedType } from "../config/types.js";
import type { OrgScope, ProjectScope, Scope } from "../config/scopes.js";

/** The kind of scope a cycle runs in. */
export type ScopeKind = Scope["kind"];

/** The scope type for a kind: `OrgScope` for `"org"`, `ProjectScope` for `"project"`. */
export type ScopeOf<K extends ScopeKind> = K extends "org" ? OrgScope : ProjectScope;

/** What `fetchLive` and `apply` work with in one scope. */
export interface CycleContext<K extends ScopeKind = ScopeKind> {
  /** In `fetchLive`, a client that refuses anything but a read. In `apply`, the full client. */
  client: AzureDevOpsClient;
  scope: ScopeOf<K>;
  /** The run's request budget. The client charges it once per request; a cycle passes it on. */
  budget: RateBudget;
}

/** What `diff` knows besides the desired and live state. */
export interface DiffContext<K extends ScopeKind = ScopeKind> {
  scope: ScopeOf<K>;
  /**
   * True when the scope's organization lists `type` in `owned` and the type is
   * one of the cycle's `ownedTypes`. Pass it to `diffCollection` as `isOwned`
   * (see `ownedPredicate` in `cycles/_shared.ts`). The runner also drops any
   * delete of a type this returns false for.
   */
  isOwned(type: string): boolean;
}

/** A cycle's diff for one scope. */
export interface CycleDiff {
  /** Creates, updates and deletes, in the order the plan lists them. `resourceType` is an `owned` name for a type the cycle can delete. */
  entries: ChangeSetEntry[];
  /** Live objects per deletable type the diff walked, keyed like `resourceType`: the removal cap's denominators. */
  managedCounts: Record<string, number>;
  /** Lines the run prints as warnings: something the cycle reports and does not change. */
  warnings?: string[];
  /**
   * Policy mistakes the live state shows in one object, such as a type the
   * organization does not offer. The object is left out of the entries, the
   * other objects still reconcile, and the run prints each as an error and
   * exits 2.
   */
  errors?: string[];
}

/** A request a cycle sends with POST to read, such as a query endpoint. Listed in the cycle's row in CYCLES.md. */
export interface ReadByPost {
  area: AreaKey;
  /** Matched against the request path after `/{organization}/`. */
  path: RegExp;
}

export interface AzureDevOpsCycle<K extends ScopeKind = ScopeKind, TDesired = unknown, TLive = unknown> {
  /** The name `--cycles` takes and the plan prints, such as `pipeline-settings`. */
  name: string;
  /** The one cross-provider verb this cycle's entries carry. */
  verb: GovernanceVerb;
  scopeKind: K;
  /** The `owned` names this cycle may delete. Empty for a cycle that never deletes. */
  ownedTypes: readonly OwnedType[];
  /** POST requests that only read. Any other non-GET request from `fetchLive` fails the cycle. */
  readsByPost?: readonly ReadByPost[];
  buildDesired(scope: ScopeOf<K>): TDesired | undefined;
  fetchLive(ctx: CycleContext<K>, desired: TDesired): Promise<TLive>;
  diff(desired: TDesired, live: TLive, ctx: DiffContext<K>): CycleDiff;
  apply(ctx: CycleContext<K>, entry: ChangeSetEntry): Promise<void>;
  /**
   * The policy path that sets `field` of `entry`, such as
   * `orgs.acme.projects.Platform.repos.api.defaultBranch`, so a folded policy's
   * plan line can name the origin. Undefined when no policy field sets it.
   */
  fieldPath(scope: ScopeOf<K>, entry: ChangeSetEntry, field: string): string | undefined;
}

/** Any cycle, whatever its types: what the registry and the runner hold. */
export type AnyCycle = AzureDevOpsCycle<ScopeKind, any, any>;

/** Declare a cycle with its types inferred, and get it back typed for the registry. */
export function defineCycle<K extends ScopeKind, TDesired, TLive>(cycle: AzureDevOpsCycle<K, TDesired, TLive>): AzureDevOpsCycle<K, TDesired, TLive> {
  return cycle;
}
