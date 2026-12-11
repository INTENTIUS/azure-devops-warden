/**
 * The mock's areas, in seed order (projects before the repositories inside
 * them). A cycle adds its endpoints by writing one module beside these, on
 * the same shape, and listing it here:
 *
 *   export default {
 *     name: "variableGroups",
 *     init(org) {},                       // add this area's empty state to a new org
 *     seed(org, orgSeed, ctx) {},         // read this area's part of a seed
 *     change(org, body, ctx) {},          // an out-of-band change from /__mock/change
 *     routes: [{ method, path, area, paging?, handle(ctx) }],
 *   };
 *
 * `path` is relative to `/{organization}/`; `{name}` segments are captured
 * into `ctx.params`. `area` keys into MOCK_API_VERSIONS, which also needs the
 * area's row from the reference.
 */

import projects from "./projects.mjs";
import repositories from "./repositories.mjs";
import operations from "./operations.mjs";
import buildGeneralSettings from "./build-general-settings.mjs";
import agentPools from "./agent-pools.mjs";
import serviceEndpoints from "./service-endpoints.mjs";
import variableGroups from "./variable-groups.mjs";
import environments from "./environments.mjs";
import identities from "./identities.mjs";
import buildDefinitions from "./build-definitions.mjs";
import policies from "./policies.mjs";
import pipelinePermissions from "./pipeline-permissions.mjs";

export const AREAS = [projects, repositories, buildGeneralSettings, operations, serviceEndpoints, variableGroups, agentPools, environments, identities, buildDefinitions, policies, pipelinePermissions];
