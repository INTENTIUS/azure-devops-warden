/**
 * Asynchronous operations, shaped as `Operation` in the 7.1 reference:
 *
 *   GET _apis/operations/{operationId}
 *
 * A project create or update starts one (`startOperation`). Its work is done
 * when it reaches `succeeded`: the first poll answers `inProgress`, the second
 * runs the work and answers `succeeded`. A test makes the next operation fail
 * with `{ area: "operations", org, failNext: true }`, or never finish with
 * `{ area: "operations", org, stallNext: true }`.
 */

import { notFound, ok } from "../http.mjs";

/** Queue an operation whose `work` runs when it completes. Returns the `OperationReference` the starting call answers with. */
export function startOperation(org, ctx, work) {
  const id = ctx.newId();
  const op = { id, status: "queued", polls: 0, work, fail: org.failNextOperation === true, stall: org.stallNextOperation === true };
  org.failNextOperation = false;
  org.stallNextOperation = false;
  org.operations.set(id, op);
  return { id, status: "queued", url: `https://dev.azure.com/${org.name}/_apis/operations/${id}` };
}

export default {
  name: "operations",

  init(org) {
    org.operations = new Map();
  },

  change(org, body) {
    if ("failNext" in body) org.failNextOperation = body.failNext === true;
    if ("stallNext" in body) org.stallNextOperation = body.stallNext === true;
    return { status: 200, body: { failNext: org.failNextOperation === true, stallNext: org.stallNextOperation === true } };
  },

  routes: [
    {
      method: "GET",
      path: "_apis/operations/{operationId}",
      area: "operations",
      handle(ctx) {
        const op = ctx.org.operations.get(ctx.params.operationId);
        if (!op) return notFound(`The operation ${ctx.params.operationId} does not exist.`);
        const view = { id: op.id, status: op.status, url: `https://dev.azure.com/${ctx.org.name}/_apis/operations/${op.id}` };
        if (op.status === "succeeded" || op.status === "failed") return ok({ ...view, ...(op.message ? { resultMessage: op.message } : {}) });
        op.polls += 1;
        if (op.stall) {
          op.status = "inProgress";
        } else if (op.polls === 1) {
          op.status = "inProgress";
        } else if (op.fail) {
          op.status = "failed";
          op.message = "The operation failed.";
        } else {
          op.work();
          op.status = "succeeded";
        }
        return ok({ ...view, status: op.status, ...(op.message ? { resultMessage: op.message } : {}) });
      },
    },
  ],
};
