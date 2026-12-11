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
import { pipelineSettingsCycle } from "./pipeline-settings.js";
import { projectsCycle } from "./projects.js";
import { reposCycle } from "./repos.js";

export const CYCLE_REGISTRY: Record<string, AnyCycle> = {
  [projectsCycle.name]: projectsCycle,
  [reposCycle.name]: reposCycle,
  [pipelineSettingsCycle.name]: pipelineSettingsCycle,
};
