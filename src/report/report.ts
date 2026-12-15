/**
 * The report: what the warden holds in an organization, and what it cannot.
 *
 * "Held" comes from a dry run of every cycle in the registry against the
 * policy, so a count here is a count `reconcile --mode dry-run` prints for
 * the same policy and state. The run goes cycle by cycle through a client
 * that notes the API area of each request; a cycle that sent a request to an
 * area `API_AREAS` marks as preview, or whose planned writes go to one
 * (`writeArea`), is marked as running on a preview API, so the mark follows
 * the client's version table. Only reads are sent: the
 * run is a dry run, and the runner gives each cycle a client that refuses a
 * write.
 *
 * "Not held" is the table in `not-held.ts`.
 */

import type { AreaKey } from "../auth/api-versions.js";
import { API_AREAS } from "../auth/api-versions.js";
import type { AzureDevOpsClient } from "../auth/client.js";
import { DEFAULT_REQUEST_BUDGET } from "../auth/options.js";
import type { GovernanceConfig } from "../config/types.js";
import type { AnyCycle } from "../reconcile/cycle.js";
import type { PolicyProvenance } from "../reconcile/origin.js";
import { runReconcile } from "../reconcile/runner.js";
import { NOT_HELD, type NotHeldSetting } from "./not-held.js";

export const REPORT_VERSION = 1;

export interface HeldRow {
  scope: string;
  cycle: string;
  /** Objects the policy declares in the scope for this cycle. */
  declared: number;
  /** Declared objects the live state already matches. */
  matching: number;
  /** Declared objects a dry run would create or update, and live objects it would delete. */
  drifted: { create: number; update: number; delete: number };
  /** True when a request the cycle sent went to an API area the client's table marks as preview. */
  preview: boolean;
  /** The preview areas the cycle sent requests to, by the client's area names. */
  previewAreas: string[];
}

export interface ReportWarning {
  scope: string;
  cycle: string;
  message: string;
}

export interface ReportFailure {
  scope: string;
  cycle: string;
  stage: string;
  error: string;
}

export interface Report {
  version: number;
  organization: string;
  /** Cycles that ran in no scope because no scope declares their section. */
  notDeclared: string[];
  held: HeldRow[];
  warnings: ReportWarning[];
  /** Policy mistakes only the live state shows. */
  policyErrors: string[];
  /** Reads that failed, and work the request budget did not reach. */
  failures: ReportFailure[];
  notHeld: NotHeldSetting[];
  /** The sentence that says the warden does not read or write the not-held settings. */
  notHeldStatement: string;
}

export const NOT_HELD_STATEMENT =
  "The warden does not read or write any of these settings, and a clean reconcile says nothing about them. The list holds strong controls that have no REST API, or only a preview one; it is not everything the warden leaves alone. Nor does it hold Git security permissions, group membership, role assignments on service connections, environments, variable groups and agent pools, checks on resources other than environments, secure files, audit streams or extensions.";

export interface BuildReportOptions {
  organization: string;
  config: GovernanceConfig;
  client: AzureDevOpsClient;
  cycles: readonly AnyCycle[];
  requestBudget?: number;
  provenance?: PolicyProvenance;
}

/** A client that notes the area of each request and passes it on. */
function recordingClient(client: AzureDevOpsClient, areas: Set<AreaKey>): AzureDevOpsClient {
  return {
    get organization() {
      return client.organization;
    },
    get rateLimit() {
      return client.rateLimit;
    },
    request(req, budget) {
      areas.add(req.area);
      return client.request(req, budget);
    },
    get(area, path, budget, query) {
      areas.add(area);
      return client.get(area, path, budget, query);
    },
    send(method, area, path, body, budget, query) {
      areas.add(area);
      return client.send(method, area, path, body, budget, query);
    },
    list(area, path, budget, opts) {
      areas.add(area);
      return client.list(area, path, budget, opts);
    },
    projectId: (name, budget) => client.projectId(name, budget),
    repositoryId: (project, name, budget) => client.repositoryId(project, name, budget),
  } as AzureDevOpsClient;
}

export async function buildReport(opts: BuildReportOptions): Promise<Report> {
  const report: Report = {
    version: REPORT_VERSION,
    organization: opts.organization,
    notDeclared: [],
    held: [],
    warnings: [],
    policyErrors: [],
    failures: [],
    notHeld: NOT_HELD.map((r) => ({ ...r })),
    notHeldStatement: NOT_HELD_STATEMENT,
  };
  let budget = opts.requestBudget ?? DEFAULT_REQUEST_BUDGET;
  for (const cycle of opts.cycles) {
    const areas = new Set<AreaKey>();
    const result = await runReconcile({
      config: opts.config,
      client: recordingClient(opts.client, areas),
      cycles: [cycle],
      mode: "dry-run",
      requestBudget: budget,
      provenance: opts.provenance,
    });
    budget = result.budgetRemaining;
    for (const cs of result.changeSets) for (const e of cs.entries) {
      const area = cycle.writeArea?.(e);
      if (area !== undefined) areas.add(area);
    }
    const previewAreas = [...areas].filter((a) => API_AREAS[a].preview).sort();
    for (const cr of result.cycles) {
      const { create, update, delete: del } = cr.counts;
      report.held.push({
        scope: cr.org,
        cycle: cycle.name,
        declared: cr.declared,
        matching: Math.max(0, cr.declared - create - update),
        drifted: { create, update, delete: del },
        preview: previewAreas.length > 0,
        previewAreas,
      });
      for (const message of cr.warnings) report.warnings.push({ scope: cr.org, cycle: cycle.name, message });
    }
    report.notDeclared.push(...result.notDeclared);
    report.policyErrors.push(...result.policyErrors);
    for (const e of result.errored) report.failures.push({ scope: e.org, cycle: e.name, stage: e.stage, error: e.error });
    for (const name of result.deferred.skippedCycles) report.failures.push({ scope: "", cycle: name, stage: "budget", error: "the request budget ran out before this cycle ran" });
    for (const s of result.deferred.skippedEntries) {
      report.failures.push({ scope: "", cycle: s.cycleName, stage: "budget", error: "the request budget ran out before this cycle finished" });
    }
  }
  return report;
}

/** The report as Markdown. */
export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`# azure-devops-warden report for ${r.organization}`, "");
  out.push("## Held", "");
  if (r.held.length === 0) {
    out.push("No cycle ran: the policy declares no section any cycle holds.", "");
  } else {
    out.push("| Scope | Cycle | Declared | Matching | Create | Update | Delete | Preview API |", "|---|---|---|---|---|---|---|---|");
    for (const h of r.held) {
      out.push(`| ${h.scope} | ${h.cycle} | ${h.declared} | ${h.matching} | ${h.drifted.create} | ${h.drifted.update} | ${h.drifted.delete} | ${h.preview ? "yes" : "no"} |`);
    }
    out.push("");
    out.push("Create and update count declared objects that differ from the live state; delete counts live objects the policy lists as owned and does not declare.", "");
  }
  if (r.notDeclared.length > 0) out.push(`Cycles the policy does not declare in any scope: ${r.notDeclared.join(", ")}.`, "");

  out.push("## Warnings", "");
  if (r.warnings.length === 0) out.push("None.", "");
  else {
    for (const w of r.warnings) out.push(`- ${w.scope} ${w.cycle}: ${w.message}`);
    out.push("");
  }

  if (r.policyErrors.length > 0) {
    out.push("## Policy errors", "");
    for (const e of r.policyErrors) out.push(`- ${e}`);
    out.push("");
  }
  if (r.failures.length > 0) {
    out.push("## Reads that failed", "");
    for (const f of r.failures) out.push(`- ${f.scope === "" ? f.cycle : `${f.scope} ${f.cycle}`} (${f.stage}): ${f.error}`);
    out.push("");
  }

  out.push("## Not held", "", r.notHeldStatement, "");
  for (const n of r.notHeld) {
    out.push(`- ${n.setting}. Check it at: ${n.page}. Documentation: ${n.docs}`);
  }
  out.push("");
  return out.join("\n");
}
