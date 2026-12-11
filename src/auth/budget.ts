/**
 * A `RateBudget` outside chant's reconcile loop, for commands that call the
 * client directly (such as `dump` or `repos`) and for tests. Inside
 * `runReconcile` the loop makes its own from `requestBudget`.
 *
 * Same rule as chant's: `use()` throws once the budget is at zero, so a budget
 * of n allows n requests.
 */

import { BudgetExhaustedError, type RateBudget } from "@intentius/chant/reconcile";

export function createRequestBudget(size: number): RateBudget & { readonly used: number } {
  let remaining = size;
  let used = 0;
  return {
    get remaining() {
      return remaining;
    },
    get exhausted() {
      return remaining <= 0;
    },
    get used() {
      return used;
    },
    use(n = 1) {
      if (remaining <= 0) throw new BudgetExhaustedError();
      remaining = Math.max(0, remaining - n);
      used += n;
    },
  };
}
