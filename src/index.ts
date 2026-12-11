/**
 * azure-devops-warden public surface.
 *
 * Grows as the client, policy types, reconcile runner and cycles are built.
 */

// The Azure DevOps client and its connection flags.
export * from "./auth/index.js";

export { COMMAND_REGISTRY } from "./cli/registry.js";
export type { Command, CommandIO, Output } from "./cli/registry.js";
export { runCli, usage, BIN_NAME } from "./cli/run.js";
export type { CliOptions } from "./cli/run.js";
export { reconcileCommand, parseReconcileArgs, selectCycles, RECONCILE_HELP, ReconcileArgError } from "./cli/reconcile.js";
export { dumpCommand, parseDumpArgs, DUMP_HELP, DumpArgError } from "./cli/dump.js";
export type { DumpArgs, DumpDeps } from "./cli/dump.js";
export { dumpPolicy } from "./dump/dump.js";
export type { DumpOptions, DumpResult } from "./dump/dump.js";
export { formatPolicy } from "./dump/format.js";
export type { DumpFormat } from "./dump/format.js";
export type { ReconcileArgs, ReconcileDeps } from "./cli/reconcile.js";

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
  RepoPolicyConfig,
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

// The reconcile runner and the contract a cycle meets.
export { runReconcile } from "./reconcile/runner.js";
export type { RunReconcileOptions, WardenCycleResult, WardenReconcileResult } from "./reconcile/runner.js";
export { defineCycle } from "./reconcile/cycle.js";
export type { AzureDevOpsCycle, AnyCycle, CycleContext, CycleDiff, DiffContext, ReadByPost, ScopeKind, ScopeOf } from "./reconcile/cycle.js";
export type { DumpContext, DumpPart } from "./reconcile/cycle.js";
export { entryLines, formatPlanLine } from "./reconcile/plan.js";
export type { PlanLine } from "./reconcile/plan.js";
export { readOnlyClient, ReadOnlyViolationError } from "./reconcile/read-only.js";
export { CYCLE_REGISTRY } from "./cycles/registry.js";
