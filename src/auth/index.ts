/** The Azure DevOps client and its connection flags. */

export { API_AREAS, HOSTS, areaOf } from "./api-versions.js";
export type { ApiArea, AreaKey, HostKey, PagingMode } from "./api-versions.js";
export { createClient, clientFromConnection, projectPath, retryAfterMs, systemClock } from "./client.js";
export type { AzureDevOpsClient, ApiRequest, ApiResponse, ClientOptions, Clock, ListOptions, QueryValue, RateLimitState } from "./client.js";
export { createRequestBudget } from "./budget.js";
export {
  ConnectionFlagError,
  UnsupportedOrganizationError,
  AzureDevOpsAuthError,
  AzureDevOpsApiError,
  RequestBudgetSpentError,
  budgetSpentMessage,
  exitCodeOf,
} from "./errors.js";
export { parseOrganization } from "./organization.js";
export { parseConnectionFlags, resolveConnection, CONNECTION_FLAGS_HELP, DEFAULT_REQUEST_BUDGET, API_URL_ENV } from "./options.js";
export type { AuthMode, Connection, ConnectionFlags, Env } from "./options.js";
export { Secret, redact } from "./secret.js";
