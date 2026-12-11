/**
 * Typed errors for reading a policy. Every one is a bad-policy condition the
 * CLI reports as exit code 2, so `exitCode` is carried on the class and the
 * command layer maps any `GovernanceConfigError` without inspecting the message.
 */

export class GovernanceConfigError extends Error {
  /** The process exit code for this error. */
  readonly exitCode = 2 as const;
  constructor(message: string) {
    super(message);
    this.name = "GovernanceConfigError";
  }
}

/** No policy file: none named and none of the default names in the working directory, or the named file does not exist. */
export class PolicyNotFoundError extends GovernanceConfigError {
  constructor(message: string) {
    super(message);
    this.name = "PolicyNotFoundError";
  }
}

/** One problem found in a policy: where, and what. */
export interface PolicyIssue {
  /** Path from the policy root, such as `orgs.acme.owned[0]`. `policy` for the root. */
  path: string;
  message: string;
}

/** The file parsed but is not a valid policy: an unknown field, a wrong type, or an unknown `owned` name. */
export class PolicyValidationError extends GovernanceConfigError {
  constructor(
    readonly file: string,
    readonly issues: PolicyIssue[],
  ) {
    super(`${file}: invalid policy\n${issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")}`);
    this.name = "PolicyValidationError";
  }
}

/** A `.ts` policy that cannot be folded because it is not data. The message carries the rule and the line. */
export class PolicyNotDataError extends GovernanceConfigError {
  constructor(message: string) {
    super(message);
    this.name = "PolicyNotDataError";
  }
}

/** `--config-mode check`: folding and running the policy gave different values. */
export class PolicyModeMismatchError extends GovernanceConfigError {
  constructor(
    readonly file: string,
    readonly folded: string,
    readonly ran: string,
  ) {
    super(`${file}: folding and running the policy disagree, so the file is not data; the run result is ${ran} and the fold is ${folded}`);
    this.name = "PolicyModeMismatchError";
  }
}
