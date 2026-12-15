/**
 * The cycles `reconcile` runs, keyed by the name `--cycles` takes. The key
 * must equal `cycle.name`; a test checks it. A run takes them in this order,
 * so a cycle that creates what another reads (projects before repositories)
 * comes first.
 *
 * A cycle adds itself with one import and one line:
 *
 *   import { pipelineSettingsCycle } from "./pipeline-settings.js";
 *   ...
 *   [pipelineSettingsCycle.name]: pipelineSettingsCycle,
 */

import type { AnyCycle } from "../reconcile/cycle.js";
import { agentPoolsCycle } from "./agent-pools.js";
import { agentQueuesCycle } from "./agent-queues.js";
import { branchPoliciesCycle } from "./branch-policies.js";
import { environmentsCycle } from "./environments.js";
import { pipelinePermissionsCycle } from "./pipeline-permissions.js";
import { pipelineSettingsCycle } from "./pipeline-settings.js";
import { pipelinesCycle } from "./pipelines.js";
import { projectsCycle } from "./projects.js";
import { repoPoliciesCycle } from "./repo-policies.js";
import { reposCycle } from "./repos.js";
import { serviceConnectionsCycle } from "./service-connections.js";
import { variableGroupsCycle } from "./variable-groups.js";

export const CYCLE_REGISTRY: Record<string, AnyCycle> = {
  [projectsCycle.name]: projectsCycle,
  [reposCycle.name]: reposCycle,
  [pipelineSettingsCycle.name]: pipelineSettingsCycle,
  [pipelinesCycle.name]: pipelinesCycle,
  [branchPoliciesCycle.name]: branchPoliciesCycle,
  [repoPoliciesCycle.name]: repoPoliciesCycle,
  [environmentsCycle.name]: environmentsCycle,
  [serviceConnectionsCycle.name]: serviceConnectionsCycle,
  [variableGroupsCycle.name]: variableGroupsCycle,
  [agentPoolsCycle.name]: agentPoolsCycle,
  [agentQueuesCycle.name]: agentQueuesCycle,
  [pipelinePermissionsCycle.name]: pipelinePermissionsCycle,
};
