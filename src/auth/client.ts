/**
 * Azure DevOps Services REST client: the one client every cycle uses.
 *
 * - Every request goes to `https://{host}/{organization}/{path}`, the host
 *   and `api-version` taken from the area's row in `API_AREAS`.
 * - `bearer` auth sends `Authorization: Bearer <token>`; `pat` sends Basic
 *   with an empty user name, as the PAT documentation describes.
 * - Every HTTP request charges the run's `RateBudget` once, retries included,
 *   because each one costs the identity against the service's rate limit.
 * - A 429 is waited out for its `Retry-After` and sent again. A success that
 *   carries `Retry-After` is kept, and the next request waits that long first:
 *   the service asks for the delay before the next request, and resending a
 *   request that succeeded could repeat a write. `X-RateLimit-Remaining: 0`
 *   without `Retry-After` slows the next request by one second.
 * - A 5xx or a network error is retried with backoff a bounded number of
 *   times. POST is not retried, since a repeated create is not safe.
 * - A 401, a 403, a 203 carrying a sign-in page, or a redirect (3xx) whose
 *   `Location` is the sign-in page (a `_signin` path) is an
 *   `AzureDevOpsAuthError` naming the organization. The client asks for a 401
 *   with `X-TFS-FedAuthRedirect: Suppress`, but a token the service cannot
 *   read can still be redirected (302) or answered with the page (203). After
 *   a 401 or a sign-in answer the client sends nothing more and repeats that
 *   error, so a run reports it once.
 * - The token never appears in an error message: messages carry the method
 *   and the path without its query string, and any echo of the token in a
 *   response body is redacted.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { BudgetExhaustedError } from "@intentius/chant/reconcile";
import { API_AREAS, HOSTS, type AreaKey, type PagingMode } from "./api-versions.js";
import { AzureDevOpsApiError, AzureDevOpsAuthError, RequestBudgetSpentError } from "./errors.js";
import type { AuthMode, Connection } from "./options.js";
import { redact, Secret } from "./secret.js";

const USER_AGENT = "azure-devops-warden (+https://github.com/INTENTIUS/azure-devops-warden)";
const CONTINUATION_HEADER = "x-ms-continuationtoken";

export type QueryValue = string | number | boolean | undefined;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export interface ClientOptions {
  organization: string;
  auth: AuthMode;
  token: Secret;
  /** Replace `https://{host}` for every host, for the test mock. */
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  /** Retries after a 5xx or a network error. Default 3. */
  maxRetries?: number;
  /** First backoff after a 5xx or a network error, doubled each retry. Default 1000 ms. */
  backoffMs?: number;
  /** Retries after a 429. Default 5. */
  maxRateLimitRetries?: number;
  /** `$top` for areas that page by `$top` and `$skip`. Default 100. */
  pageSize?: number;
}

export interface ApiRequest {
  method?: string;
  area: AreaKey;
  /** Path after `/{organization}/`, such as `_apis/projects` or `Platform/_apis/git/repositories`. Use `projectPath` to build a project-scoped one. */
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** Defaults to `application/json` when there is a body. */
  contentType?: string;
}

export interface ApiResponse<T> {
  status: number;
  headers: Headers;
  body: T;
}

export interface ListOptions {
  query?: Record<string, QueryValue>;
  /** Override the area's paging mode. */
  paging?: PagingMode;
  /** `$top` for `top-skip` paging. */
  pageSize?: number;
}

/** What the client last heard about the rate limit. */
export interface RateLimitState {
  remaining?: number;
  limit?: number;
  resource?: string;
}

export interface AzureDevOpsClient {
  readonly organization: string;
  /** Send one request (with retries) and return status, headers and parsed body. */
  request<T = unknown>(req: ApiRequest, budget: RateBudget): Promise<ApiResponse<T>>;
  get<T = unknown>(area: AreaKey, path: string, budget: RateBudget, query?: Record<string, QueryValue>): Promise<T>;
  send<T = unknown>(method: string, area: AreaKey, path: string, body: unknown, budget: RateBudget, query?: Record<string, QueryValue>): Promise<T>;
  /** Every item of a list, following the area's paging mode. */
  list<T = unknown>(area: AreaKey, path: string, budget: RateBudget, opts?: ListOptions): Promise<T[]>;
  /** A project's id from its name, looked up once per run. */
  projectId(name: string, budget: RateBudget): Promise<string>;
  /** A repository's id from its project and name, looked up once per project per run. */
  repositoryId(project: string, name: string, budget: RateBudget): Promise<string>;
  readonly rateLimit: RateLimitState;
}

/** `{project}/{rest}` with the project name escaped for the URL. */
export function projectPath(project: string, rest: string): string {
  return `${encodeURIComponent(project)}/${rest.replace(/^\/+/, "")}`;
}

export function clientFromConnection(c: Connection, extra: Omit<ClientOptions, "organization" | "auth" | "token" | "apiUrl"> = {}): AzureDevOpsClient {
  return createClient({ organization: c.organization, auth: c.auth, token: c.token, apiUrl: c.apiUrl, ...extra });
}

const RETRYABLE_METHODS = new Set(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export function createClient(opts: ClientOptions): AzureDevOpsClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const clock = opts.clock ?? systemClock;
  const maxRetries = opts.maxRetries ?? 3;
  const backoffMs = opts.backoffMs ?? 1000;
  const maxRateLimitRetries = opts.maxRateLimitRetries ?? 5;
  const defaultPageSize = opts.pageSize ?? 100;
  const org = opts.organization;
  const rawToken = opts.token.reveal();
  const authorization = opts.auth === "pat" ? `Basic ${Buffer.from(`:${rawToken}`).toString("base64")}` : `Bearer ${rawToken}`;
  const secrets = [rawToken, Buffer.from(`:${rawToken}`).toString("base64")];
  const clean = (s: string) => redact(s, secrets);

  let pauseUntil = 0;
  let latched: AzureDevOpsAuthError | undefined;
  const rateLimit: RateLimitState = {};
  const projectIds = new Map<string, string>();
  const repoIds = new Map<string, Map<string, string>>();

  function urlFor(area: AreaKey, path: string, query: Record<string, QueryValue> | undefined): { url: string; display: string } {
    const row = API_AREAS[area];
    const host = HOSTS[row.host];
    const root = opts.apiUrl ?? `https://${host}`;
    const rel = `${encodeURIComponent(org)}/${path.replace(/^\/+/, "")}`;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) params.set(k, String(v));
    }
    params.set("api-version", row.version);
    return { url: `${root}/${rel}?${params.toString()}`, display: `${host}/${rel}` };
  }

  function charge(budget: RateBudget): void {
    try {
      budget.use();
    } catch (err) {
      if (err instanceof BudgetExhaustedError) throw new RequestBudgetSpentError();
      throw err;
    }
  }

  function authError(status: number, method: string, display: string): AzureDevOpsAuthError {
    const what =
      status === 203 ? "a sign-in page (HTTP 203)" : status >= 300 && status < 400 ? `a redirect to its sign-in page (HTTP ${status})` : `HTTP ${status}`;
    return new AzureDevOpsAuthError(
      `Azure DevOps organization '${org}' answered ${method} ${display} with ${what}: the identity is missing, expired or lacks access. ` +
        "Check that the token is current and that the identity is added to the organization with an access level and the permissions this run needs.",
      org,
      status,
    );
  }

  function readRateHeaders(h: Headers): number | undefined {
    const remaining = numberHeader(h, "x-ratelimit-remaining");
    const limit = numberHeader(h, "x-ratelimit-limit");
    const resource = h.get("x-ratelimit-resource");
    if (remaining !== undefined) rateLimit.remaining = remaining;
    if (limit !== undefined) rateLimit.limit = limit;
    if (resource) rateLimit.resource = resource;
    return retryAfterMs(h, clock.now());
  }

  async function request<T>(req: ApiRequest, budget: RateBudget): Promise<ApiResponse<T>> {
    const method = (req.method ?? "GET").toUpperCase();
    const { url, display } = urlFor(req.area, req.path, req.query);
    if (latched) throw latched;

    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      // Ask for a 401 rather than a redirect to the sign-in page.
      "X-TFS-FedAuthRedirect": "Suppress",
    };
    let payload: string | undefined;
    if (req.body !== undefined) {
      headers["Content-Type"] = req.contentType ?? "application/json";
      payload = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    }

    let failures = 0;
    let throttles = 0;
    for (;;) {
      const wait = pauseUntil - clock.now();
      if (wait > 0) await clock.sleep(wait);
      charge(budget);

      let res: Response;
      try {
        res = await doFetch(url, { method, headers, body: payload, redirect: "manual" });
      } catch (err) {
        if (RETRYABLE_METHODS.has(method) && failures < maxRetries) {
          await clock.sleep(backoffMs * 2 ** failures);
          failures++;
          continue;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new AzureDevOpsApiError(
          clean(`${method} ${display} failed after ${failures + 1} attempt${failures === 0 ? "" : "s"}: network error: ${reason}`),
          undefined,
          method,
          display,
        );
      }

      const after = readRateHeaders(res.headers);

      if (res.status === 429) {
        await drain(res);
        if (throttles < maxRateLimitRetries) {
          throttles++;
          await clock.sleep(after ?? backoffMs * 2 ** (throttles - 1));
          continue;
        }
        throw new AzureDevOpsApiError(
          `${method} ${display} was still rate limited (HTTP 429) after ${throttles + 1} attempts${rateLimit.resource ? ` (${rateLimit.resource})` : ""}`,
          429,
          method,
          display,
        );
      }

      if (res.status === 401 || res.status === 403) {
        await drain(res);
        const e = authError(res.status, method, display);
        if (res.status === 401) latched = e;
        throw e;
      }

      if (res.status === 203) {
        const text = await safeText(res);
        if (isSignInPage(res.headers, text)) {
          latched = authError(203, method, display);
          throw latched;
        }
        noteDelay(after, res.headers);
        return { status: res.status, headers: res.headers, body: parseJson<T>(text, method, display) };
      }

      if (res.status >= 500) {
        const text = await safeText(res);
        if (RETRYABLE_METHODS.has(method) && failures < maxRetries) {
          await clock.sleep(after ?? backoffMs * 2 ** failures);
          failures++;
          continue;
        }
        throw new AzureDevOpsApiError(
          clean(`${method} ${display} returned ${res.status} after ${failures + 1} attempt${failures === 0 ? "" : "s"}${detail(text)}`),
          res.status,
          method,
          display,
        );
      }

      if (res.status >= 300 && res.status < 400 && isSignInRedirect(res.headers)) {
        await drain(res);
        latched = authError(res.status, method, display);
        throw latched;
      }

      if (res.status >= 300) {
        const text = await safeText(res);
        throw new AzureDevOpsApiError(clean(`${method} ${display} returned ${res.status}${detail(text)}`), res.status, method, display);
      }

      noteDelay(after, res.headers);
      const text = await safeText(res);
      return { status: res.status, headers: res.headers, body: parseJson<T>(text, method, display) };
    }
  }

  /** A success that carries Retry-After, or a spent X-RateLimit-Remaining, delays the next request. */
  function noteDelay(after: number | undefined, h: Headers): void {
    if (after !== undefined) {
      pauseUntil = Math.max(pauseUntil, clock.now() + after);
    } else if (numberHeader(h, "x-ratelimit-remaining") === 0) {
      pauseUntil = Math.max(pauseUntil, clock.now() + 1000);
    }
  }

  async function list<T>(area: AreaKey, path: string, budget: RateBudget, lopts: ListOptions = {}): Promise<T[]> {
    const mode = lopts.paging ?? API_AREAS[area].paging;
    const out: T[] = [];
    if (mode === "none") {
      const res = await request<unknown>({ area, path, query: lopts.query }, budget);
      return valuesOf<T>(res.body);
    }
    if (mode === "top-skip") {
      const top = lopts.pageSize ?? defaultPageSize;
      for (let skip = 0; ; skip += top) {
        const res = await request<unknown>({ area, path, query: { ...lopts.query, $top: top, $skip: skip } }, budget);
        const page = valuesOf<T>(res.body);
        out.push(...page);
        if (page.length < top) return out;
      }
    }
    const seen = new Set<string>();
    let token: string | undefined;
    for (;;) {
      const query = { ...lopts.query, ...(lopts.pageSize ? { $top: lopts.pageSize } : {}), continuationToken: token };
      const res = await request<unknown>({ area, path, query }, budget);
      out.push(...valuesOf<T>(res.body));
      const next = res.headers.get(CONTINUATION_HEADER) ?? undefined;
      if (!next) return out;
      if (seen.has(next)) {
        throw new AzureDevOpsApiError(`GET ${HOSTS[API_AREAS[area].host]}/${org}/${path} repeated a continuation token; stopped paging`, res.status, "GET", path);
      }
      seen.add(next);
      token = next;
    }
  }

  return {
    organization: org,
    rateLimit,
    request,
    async get<T>(area: AreaKey, path: string, budget: RateBudget, query?: Record<string, QueryValue>): Promise<T> {
      return (await request<T>({ area, path, query }, budget)).body;
    },
    async send<T>(method: string, area: AreaKey, path: string, body: unknown, budget: RateBudget, query?: Record<string, QueryValue>): Promise<T> {
      return (await request<T>({ method, area, path, body, query }, budget)).body;
    },
    list,
    async projectId(name: string, budget: RateBudget): Promise<string> {
      const key = name.toLowerCase();
      // Read once per run, and again on a miss: a project created or renamed in this run is not in the first read.
      let id = projectIds.get(key);
      if (id === undefined) {
        const projects = await list<{ id: string; name: string }>("projects", "_apis/projects", budget);
        projectIds.clear();
        for (const p of projects) projectIds.set(p.name.toLowerCase(), p.id);
        id = projectIds.get(key);
      }
      if (id === undefined) {
        throw new AzureDevOpsApiError(`project '${name}' was not found in organization '${org}'`, 404, "GET", "_apis/projects");
      }
      return id;
    },
    async repositoryId(project: string, name: string, budget: RateBudget): Promise<string> {
      const pkey = project.toLowerCase();
      let id = repoIds.get(pkey)?.get(name.toLowerCase());
      if (id === undefined) {
        // Read once per project, and again on a miss: a repository created or renamed in this run is not in the first read.
        const path = projectPath(project, "_apis/git/repositories");
        const list_ = await list<{ id: string; name: string }>("repositories", path, budget);
        const repos = new Map(list_.map((r) => [r.name.toLowerCase(), r.id]));
        repoIds.set(pkey, repos);
        id = repos.get(name.toLowerCase());
      }
      if (id === undefined) {
        throw new AzureDevOpsApiError(`repository '${name}' was not found in project '${project}' of organization '${org}'`, 404, "GET", "_apis/git/repositories");
      }
      return id;
    },
  };
}

function valuesOf<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === "object" && Array.isArray((body as { value?: unknown }).value)) return (body as { value: T[] }).value;
  return [];
}

function numberHeader(h: Headers, name: string): number | undefined {
  const v = h.get(name);
  if (v === null || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Retry-After in milliseconds: delta seconds (fractions allowed) or an HTTP date. */
export function retryAfterMs(h: Headers, now: number): number | undefined {
  const v = h.get("retry-after");
  if (v === null || v.trim() === "") return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs * 1000));
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function isSignInPage(h: Headers, text: string): boolean {
  const type = h.get("content-type") ?? "";
  return /text\/html/i.test(type) || /^\s*(<!doctype html|<html)/i.test(text);
}

/** A redirect whose `Location` is the service's sign-in page, such as `https://app.vssps.visualstudio.com/_signin?...`. */
function isSignInRedirect(h: Headers): boolean {
  const location = h.get("location");
  if (location === null || location === "") return false;
  try {
    return /\/_signin(\/|$)/i.test(new URL(location, "https://dev.azure.com").pathname);
  } catch {
    return /\/_signin/i.test(location);
  }
}

async function drain(res: Response): Promise<void> {
  await safeText(res);
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function detail(text: string): string {
  if (!text) return "";
  try {
    const j = JSON.parse(text) as { message?: unknown };
    if (typeof j.message === "string") return `: ${j.message.slice(0, 300)}`;
  } catch {
    // not JSON
  }
  return `: ${text.replace(/\s+/g, " ").slice(0, 300)}`;
}

function parseJson<T>(text: string, method: string, display: string): T {
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AzureDevOpsApiError(`${method} ${display} did not return JSON`, undefined, method, display);
  }
}
