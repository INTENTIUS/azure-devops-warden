/**
 * Typed errors from the connection flags and the API client. Each carries the
 * process exit code, so the command layer maps an error to an exit code
 * without reading its message: 2 for a flag or environment the person must
 * fix before a run can start, 3 for a failure during the run.
 */

import { BudgetExhaustedError } from "@intentius/chant/reconcile";

/** A connection flag is missing or wrong, or names an unset variable. Exit 2. */
export class ConnectionFlagError extends Error {
  readonly exitCode = 2 as const;
  constructor(
    message: string,
    /** The flag the person has to change, such as `--token-env`. */
    readonly flag: string,
  ) {
    super(message);
    this.name = "ConnectionFlagError";
  }
}

/** The organization is not on Azure DevOps Services. Exit 2. */
export class UnsupportedOrganizationError extends ConnectionFlagError {
  constructor(message: string, flag: string) {
    super(message, flag);
    this.name = "UnsupportedOrganizationError";
  }
}

/**
 * The service turned the identity away: a 401, a 403, a 203 carrying a
 * sign-in page, or a redirect to the sign-in page. The message names the
 * organization. Exit 3.
 */
export class AzureDevOpsAuthError extends Error {
  readonly exitCode = 3 as const;
  constructor(
    message: string,
    readonly organization: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "AzureDevOpsAuthError";
  }
}

/** Any other failed request, after retries where they apply. Exit 3. */
export class AzureDevOpsApiError extends Error {
  readonly exitCode = 3 as const;
  constructor(
    message: string,
    /** The HTTP status, or undefined for a network error. */
    readonly status: number | undefined,
    readonly method: string,
    /** The request path without its query string. */
    readonly path: string,
  ) {
    super(message);
    this.name = "AzureDevOpsApiError";
  }
}

/**
 * The run's request budget is spent. A `BudgetExhaustedError`, so chant's
 * reconcile loop defers the remaining work as it does for any spent budget;
 * the message names the flag that raises it. Exit 3.
 */
export class RequestBudgetSpentError extends BudgetExhaustedError {
  readonly exitCode = 3 as const;
  constructor() {
    super(budgetSpentMessage());
    this.name = "RequestBudgetSpentError";
  }
}

/** The message for a spent request budget. The command layer prints it when a run ends with deferred work. */
export function budgetSpentMessage(budget?: number): string {
  const size = budget === undefined ? "" : ` of ${budget} requests`;
  return `the request budget${size} is spent before the run finished; raise it with --request-budget <n>`;
}

/** The exit code for an error from this module, or undefined for any other error. */
export function exitCodeOf(err: unknown): 2 | 3 | undefined {
  if (
    err instanceof ConnectionFlagError ||
    err instanceof AzureDevOpsAuthError ||
    err instanceof AzureDevOpsApiError ||
    err instanceof RequestBudgetSpentError
  ) {
    return err.exitCode;
  }
  return undefined;
}
