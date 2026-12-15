/**
 * The api-version each area takes, copied by hand from the Azure DevOps REST
 * reference at 7.1. The mock answers a request without `api-version`, or with
 * any other value, with a 400.
 *
 * This table is kept apart from the client's (`src/auth/api-versions.ts`) on
 * purpose: if the client's table is wrong, the mock catches it instead of
 * agreeing with it. When a cycle adds an area, add its row here from the
 * reference page, not from the client.
 */

export const MOCK_API_VERSIONS = {
  // core/projects/list, core/projects/get
  projects: "7.1",
  // git/repositories/list, get, create, update, delete
  repositories: "7.1",
  // git/pushes/create
  pushes: "7.1",
  // git/refs/update-refs
  refs: "7.1",
  // operations/operations/get
  operations: "7.1",
  // build/general-settings/get, update
  buildGeneralSettings: "7.1",
  // policy/configurations/list
  policyConfigurations: "7.1",
  // build/definitions/list, get, create, update, delete
  buildDefinitions: "7.1",
  // policy/types/list
  policyTypes: "7.1",
  // serviceendpoint/endpoints/get-service-endpoints
  serviceEndpoints: "7.1",
  // approvalsandchecks/pipeline-permissions/get
  pipelinePermissions: "7.1-preview.1",
  // distributedtask/environments/list
  environments: "7.1",
  // approvalsandchecks/check-configurations/list
  checkConfigurations: "7.1-preview.1",
  // ims/identities/read-identities
  identities: "7.1",
  // distributedtask/variablegroups/get-variable-groups
  variableGroups: "7.1",
  // distributedtask/pools/get-agent-pools
  agentPools: "7.1",
  // distributedtask/queues/get-agent-queues
  agentQueues: "7.1",
};
