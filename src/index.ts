/**
 * azure-devops-warden public surface.
 *
 * Grows as the client, policy types, reconcile runner and cycles are built.
 */

// The Azure DevOps client and its connection flags.
export * from "./auth/index.js";

export { COMMAND_REGISTRY } from "./cli/registry.js";
export type { Command } from "./cli/registry.js";
export { runCli, usage, BIN_NAME } from "./cli/run.js";
export type { CliOptions, Output } from "./cli/run.js";

export { OWNED_TYPES } from "./config/types.js";
export type {
  GovernanceConfig,
  OrgConfig,
  ProjectConfig,
  RepoConfig,
  OwnedType,
  AgentPoolConfig,
  PipelineSettingsConfig,
  BranchPolicyConfig,
  ServiceConnectionConfig,
  EnvironmentConfig,
  VariableGroupConfig,
} from "./config/types.js";
export { loadGovernancePolicy, loadGovernanceConfig } from "./config/load.js";
export type { ConfigMode, LoadedPolicy } from "./config/load.js";
export { resolveConfigPath, requireConfigPath } from "./config/resolve.js";
export {
  GovernanceConfigError,
  PolicyNotFoundError,
  PolicyValidationError,
  PolicyNotDataError,
  PolicyModeMismatchError,
} from "./config/errors.js";
export type { PolicyIssue } from "./config/errors.js";
export { policyIssues, assertValidPolicy, readGovernanceSchema } from "./config/validate.js";
export { resolveScopes, parseScopeId, orgScopeId, projectScopeId } from "./config/scopes.js";
export type { Scope, OrgScope, ProjectScope } from "./config/scopes.js";
export { originAt, formatOrigin, formatOrigins, policyPath } from "./reconcile/origin.js";
export type { FieldOrigin, PolicyProvenance, SourceLocation } from "./reconcile/origin.js";
