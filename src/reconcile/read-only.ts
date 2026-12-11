/**
 * The client a cycle reads live state with. It passes GET through, and POST
 * only for the requests the cycle lists as reads (`readsByPost`); anything
 * else is refused before it is sent. `fetchLive` gets this client in a dry run
 * and in an apply, so reading the live state can never change it.
 */

import type { ApiRequest, AzureDevOpsClient } from "../auth/client.js";
import type { AreaKey } from "../auth/api-versions.js";
import type { ReadByPost } from "./cycle.js";

/** A cycle tried to send a write while it was reading live state. */
export class ReadOnlyViolationError extends Error {
  constructor(cycle: string, method: string, path: string) {
    super(
      `cycle ${cycle} tried to send ${method} ${path} while reading live state; a read sends GET, or POST only where the cycle lists the request in readsByPost`,
    );
    this.name = "ReadOnlyViolationError";
  }
}

export function readOnlyClient(client: AzureDevOpsClient, cycle: string, readsByPost: readonly ReadByPost[] = []): AzureDevOpsClient {
  const check = (method: string | undefined, area: AreaKey, path: string): void => {
    const m = (method ?? "GET").toUpperCase();
    if (m === "GET") return;
    const bare = path.split("?")[0].replace(/^\/+/, "");
    if (m === "POST" && readsByPost.some((r) => r.area === area && r.path.test(bare))) return;
    throw new ReadOnlyViolationError(cycle, m, bare);
  };
  return {
    get organization() {
      return client.organization;
    },
    get rateLimit() {
      return client.rateLimit;
    },
    request(req: ApiRequest, budget) {
      check(req.method, req.area, req.path);
      return client.request(req, budget);
    },
    get: (area, path, budget, query) => client.get(area, path, budget, query),
    send(method, area, path, body, budget, query) {
      check(method, area, path);
      return client.send(method, area, path, body, budget, query);
    },
    list: (area, path, budget, opts) => client.list(area, path, budget, opts),
    projectId: (name, budget) => client.projectId(name, budget),
    repositoryId: (project, name, budget) => client.repositoryId(project, name, budget),
  } as AzureDevOpsClient;
}
