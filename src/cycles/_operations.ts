/**
 * Asynchronous operations. A project create (202) and a project update (200)
 * both answer with an operation reference, and the change is done only when
 * `GET _apis/operations/{id}` reports `succeeded`. `waitForOperation` polls
 * it and throws when the operation fails, is cancelled, or does not finish in
 * time, so the entry that started it is a failed change.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";

export interface OperationRef {
  id?: string;
  status?: string;
  url?: string;
}

interface OperationState extends OperationRef {
  resultMessage?: string;
  detailedMessage?: string;
}

/** How `waitForOperation` polls. Tests replace the fields; a run uses the defaults. */
export const operationPolling = {
  intervalMs: 500,
  maxIntervalMs: 3000,
  timeoutMs: 120_000,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  now: (): number => Date.now(),
};

const DONE = new Set(["succeeded"]);
const FAILED = new Set(["failed", "cancelled"]);

/**
 * Wait for the operation a write answered with. `what` names the change in
 * the error ("create project Platform"). A response without an operation id
 * is taken as complete.
 */
export async function waitForOperation(client: AzureDevOpsClient, ref: OperationRef | undefined, what: string, budget: RateBudget): Promise<void> {
  if (!ref?.id) return;
  if (ref.status && DONE.has(ref.status)) return;
  const started = operationPolling.now();
  let wait = operationPolling.intervalMs;
  for (;;) {
    const op = await client.get<OperationState>("operations", `_apis/operations/${encodeURIComponent(ref.id)}`, budget);
    if (op.status && DONE.has(op.status)) return;
    if (op.status && FAILED.has(op.status)) {
      const why = op.resultMessage ?? op.detailedMessage;
      throw new Error(`${what}: the operation ${op.status}${why ? `: ${why}` : ""}`);
    }
    if (operationPolling.now() - started >= operationPolling.timeoutMs) {
      throw new Error(`${what}: the operation was still ${op.status ?? "pending"} after ${Math.round(operationPolling.timeoutMs / 1000)} seconds`);
    }
    await operationPolling.sleep(wait);
    wait = Math.min(operationPolling.maxIntervalMs, Math.round(wait * 1.5));
  }
}
