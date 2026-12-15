/**
 * The one table of Azure DevOps API areas: which host each lives on, the
 * api-version every request to it sends, and how its list calls page.
 *
 * This file is the only place in `src/` that writes an api-version. A test
 * (`api-versions.test.ts`) fails if a version string appears anywhere else, so
 * a bump is one edit here. Values are the ones the Azure DevOps REST reference
 * gives at 7.1: `7.1` where the area is GA there, the preview string where the
 * 7.1 reference only offers a preview. `preview: true` marks the second kind,
 * and CYCLES.md names every cycle that runs on one.
 *
 * A later cycle adds its area by adding one row.
 */

/** Hosts of Azure DevOps Services. Every URL is `https://{host}/{organization}/...`. */
export const HOSTS = {
  /** Most areas: projects, Git, build, policy, pipelines, distributed task, service endpoints. */
  dev: "dev.azure.com",
  /** Graph, identities and tokens. */
  vssps: "vssps.dev.azure.com",
  /** Auditing and audit streams. */
  audit: "auditservice.dev.azure.com",
  /** Extension management. */
  extmgmt: "extmgmt.dev.azure.com",
} as const;

export type HostKey = keyof typeof HOSTS;

/**
 * How a list call pages.
 *
 * - `continuation`: the response carries an `x-ms-continuationtoken` header,
 *   sent back as the `continuationToken` query parameter until it is absent.
 * - `top-skip`: the client sends `$top` and `$skip` and stops at a short page.
 * - `none`: the list returns everything in one response.
 */
export type PagingMode = "continuation" | "top-skip" | "none";

export interface ApiArea {
  host: HostKey;
  /** The `api-version` query value every request to this area sends. */
  version: string;
  /** True when the 7.1 reference offers this area only as a preview version. */
  preview: boolean;
  paging: PagingMode;
  /** The reference page the row was read from, for the next person who bumps it. */
  reference: string;
}

const REF = "https://learn.microsoft.com/rest/api/azure/devops";

export const API_AREAS = {
  /** `_apis/projects`. Documents `$top` and `$skip`. */
  projects: { host: "dev", version: "7.1", preview: false, paging: "top-skip", reference: `${REF}/core/projects/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/git/repositories`. Documents no paging parameter. */
  repositories: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/git/repositories/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/git/repositories/{repositoryId}/pushes`: the first commit of a repository declared with `initialize`. */
  pushes: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/git/pushes/create?view=azure-devops-rest-7.1` },
  /** `_apis/operations/{operationId}`, polled after a project create or update. */
  operations: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/operations/operations/get?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/build/generalsettings`. */
  buildGeneralSettings: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/build/general-settings/get?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/policy/configurations`. Documents `$top` and `continuationToken`. */
  policyConfigurations: { host: "dev", version: "7.1", preview: false, paging: "continuation", reference: `${REF}/policy/configurations/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/build/definitions`: pipeline names to definition ids, and the `pipelines` cycle's create, get, update and delete. The list documents `$top` and `continuationToken`. */
  buildDefinitions: { host: "dev", version: "7.1", preview: false, paging: "continuation", reference: `${REF}/build/definitions/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/policy/types`. */
  policyTypes: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/policy/types/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/serviceendpoint/endpoints`. */
  serviceEndpoints: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/serviceendpoint/endpoints/get-service-endpoints?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/pipelines/pipelinepermissions/{resourceType}/{resourceId}`. */
  pipelinePermissions: { host: "dev", version: "7.1-preview.1", preview: true, paging: "none", reference: `${REF}/approvalsandchecks/pipeline-permissions/get?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/distributedtask/environments`. Documents `$top` and `continuationToken`. */
  environments: { host: "dev", version: "7.1", preview: false, paging: "continuation", reference: `${REF}/distributedtask/environments/list?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/pipelines/checks/configurations`. */
  checkConfigurations: { host: "dev", version: "7.1-preview.1", preview: true, paging: "none", reference: `${REF}/approvalsandchecks/check-configurations/list?view=azure-devops-rest-7.1` },
  /** `_apis/identities` on the vssps host: names to identity ids for approvers. */
  identities: { host: "vssps", version: "7.1", preview: false, paging: "none", reference: `${REF}/ims/identities/read-identities?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/distributedtask/variablegroups`. Documents `$top` and `continuationToken`. */
  variableGroups: { host: "dev", version: "7.1", preview: false, paging: "continuation", reference: `${REF}/distributedtask/variablegroups/get-variable-groups?view=azure-devops-rest-7.1` },
  /** `_apis/distributedtask/pools`. */
  agentPools: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/distributedtask/pools/get-agent-pools?view=azure-devops-rest-7.1` },
  /** `{project}/_apis/distributedtask/queues`. */
  agentQueues: { host: "dev", version: "7.1", preview: false, paging: "none", reference: `${REF}/distributedtask/queues/get-agent-queues?view=azure-devops-rest-7.1` },
} as const satisfies Record<string, ApiArea>;

export type AreaKey = keyof typeof API_AREAS;

export function areaOf(key: AreaKey): ApiArea {
  return API_AREAS[key];
}
