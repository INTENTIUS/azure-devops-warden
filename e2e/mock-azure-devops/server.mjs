#!/usr/bin/env node
/**
 * Stateful mock of the Azure DevOps Services REST API, for the hermetic
 * end-to-end suite. Plain node, no dependencies, in-memory state.
 *
 * It follows the documented API (the REST reference at 7.1), not observed
 * behaviour of the service. Every API request goes through, in order:
 *
 *   1. the request log
 *   2. an injected response, if the test queued one (/__mock/next)
 *   3. auth: `Bearer <token>` or Basic with a PAT, against the mock's tokens
 *   4. the organization (the first path segment)
 *   5. the route, from the area modules in ./areas
 *   6. the api-version, from ./api-versions.mjs: missing or different is a 400
 *   7. the area's handler
 *
 * Control path (no auth):
 *
 *   GET    /__mock/health
 *   POST   /__mock/reset      [seed]        back to the default seed, or to the given one;
 *                                            clears the log, queued responses and paging
 *   POST   /__mock/seed       seed          add organizations, projects, repositories
 *   POST   /__mock/change     {area, org, ...}  an out-of-band change, made behind the warden's back
 *   POST   /__mock/next       {status, retryAfter?, headers?, body?, signIn?, count?, method?, path?}
 *                                            answer the next matching request(s) with this
 *   POST   /__mock/paginate   {area, pageSize}  serve that area's lists in pages with a
 *                                            continuation token; pageSize 0 stops
 *   GET    /__mock/log                      the request log
 *   DELETE /__mock/log                      clear it
 *
 * Seed shape: `{ orgs: { acme: { projects: { Platform: { description, repos: { api: { defaultBranch } } } } } } }`.
 *
 * In a test: `const mock = await startMock()`, then `mock.url`, `mock.control.*`, `mock.close()`.
 * Standalone: `node e2e/mock-azure-devops/server.mjs` (PORT, default 8189).
 */

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { MOCK_API_VERSIONS } from "./api-versions.mjs";
import { AREAS } from "./areas/index.mjs";
import { badRequest, error, notFound } from "./http.mjs";

export const MOCK_TOKENS = { bearer: "mock-entra-token", pat: "mock-organization-pat" };

export const DEFAULT_SEED = {
  orgs: {
    acme: {
      projects: {
        Platform: { description: "Platform services", repos: { api: {}, web: { defaultBranch: "refs/heads/trunk" } } },
        Data: { description: "Data pipelines", repos: { pipelines: {} } },
      },
    },
  },
};

const SIGN_IN_PAGE = "<!DOCTYPE html><html><head><title>Azure DevOps Services | Sign In</title></head><body>Sign in</body></html>";

export function createMock(options = {}) {
  const areas = options.areas ?? AREAS;
  const versions = options.versions ?? MOCK_API_VERSIONS;
  const tokens = { ...MOCK_TOKENS, ...(options.tokens ?? {}) };
  const defaultSeed = options.seed ?? DEFAULT_SEED;

  const routes = areas.flatMap((a) =>
    a.routes.map((r) => {
      if (!(r.area in versions)) throw new Error(`mock route ${r.method} ${r.path} names area ${r.area}, which has no api-version row`);
      return { ...r, segments: r.path.split("/") };
    }),
  );

  let state;
  let idCounter;
  const ctxBase = {
    newId: () => `00000000-0000-4000-8000-${(++idCounter).toString(16).padStart(12, "0")}`,
    now: () => new Date(Date.UTC(2026, 0, 1) + idCounter * 1000).toISOString(),
  };

  function newOrg(name) {
    const org = { name, id: ctxBase.newId() };
    for (const a of areas) a.init?.(org);
    return org;
  }

  function seed(s) {
    for (const [name, orgSeed] of Object.entries(s?.orgs ?? {})) {
      if (!state.orgs.has(name.toLowerCase())) state.orgs.set(name.toLowerCase(), newOrg(name));
      const org = state.orgs.get(name.toLowerCase());
      for (const a of areas) a.seed?.(org, orgSeed ?? {}, ctxBase);
    }
  }

  function reset(s = defaultSeed) {
    idCounter = 0;
    state = { orgs: new Map(), log: [], next: [], pageSize: {} };
    seed(s);
  }
  reset();

  function authScheme(header) {
    if (!header) return { scheme: "none", ok: false };
    const [scheme, value = ""] = header.split(" ", 2);
    if (scheme === "Bearer") return { scheme: "bearer", ok: value === tokens.bearer };
    if (scheme === "Basic") {
      const decoded = Buffer.from(value, "base64").toString();
      const pat = decoded.slice(decoded.indexOf(":") + 1);
      return { scheme: "basic", ok: decoded.includes(":") && pat === tokens.pat };
    }
    return { scheme: "other", ok: false };
  }

  function matchRoute(method, rest) {
    for (const r of routes) {
      if (r.method !== method || r.segments.length !== rest.length) continue;
      const params = {};
      let hit = true;
      for (let i = 0; i < rest.length; i++) {
        const s = r.segments[i];
        if (s.startsWith("{") && s.endsWith("}")) params[s.slice(1, -1)] = rest[i];
        else if (s.toLowerCase() !== rest[i].toLowerCase()) {
          hit = false;
          break;
        }
      }
      if (hit) return { route: r, params };
    }
    return undefined;
  }

  /** The api-version from the query, or from `Accept: application/json;api-version=...`, as the reference allows both. */
  function requestedVersion(url, req) {
    const q = url.searchParams.get("api-version");
    if (q !== null) return q;
    const m = /api-version=([^;,\s]+)/.exec(req.headers.accept ?? "");
    return m ? m[1] : undefined;
  }

  function control(method, seg, body) {
    const [what] = seg;
    if (what === "health" && method === "GET") return { status: 200, body: { ok: true } };
    if (what === "reset" && method === "POST") {
      reset(body && Object.keys(body).length > 0 ? body : defaultSeed);
      return { status: 200, body: { ok: true } };
    }
    if (what === "seed" && method === "POST") {
      seed(body);
      return { status: 200, body: { ok: true } };
    }
    if (what === "change" && method === "POST") {
      const area = areas.find((a) => a.name === body?.area);
      if (!area?.change) return { status: 400, body: { message: `no area ${body?.area} with out-of-band changes` } };
      const org = state.orgs.get(String(body.org ?? "").toLowerCase());
      if (!org) return { status: 404, body: { message: `no organization ${body.org}` } };
      return area.change(org, body, ctxBase);
    }
    if (what === "next" && method === "POST") {
      const n = body ?? {};
      state.next.push({ ...n, count: n.count ?? 1 });
      return { status: 200, body: { queued: state.next.length } };
    }
    if (what === "paginate" && method === "POST") {
      const lists = routes.filter((r) => r.area === body?.area && r.paging?.continuation);
      if (lists.length === 0) return { status: 400, body: { message: `area ${body?.area} documents no continuation token` } };
      state.pageSize[body.area] = Number(body.pageSize ?? 0);
      return { status: 200, body: { ok: true } };
    }
    if (what === "log" && method === "GET") return { status: 200, body: state.log };
    if (what === "log" && method === "DELETE") {
      state.log = [];
      return { status: 204 };
    }
    return { status: 404, body: { message: `unknown control ${method} /__mock/${seg.join("/")}` } };
  }

  function takeInjected(method, path) {
    const i = state.next.findIndex((n) => (!n.method || n.method === method) && (!n.path || path.includes(n.path)));
    if (i < 0) return undefined;
    const n = state.next[i];
    n.count -= 1;
    if (n.count <= 0) state.next.splice(i, 1);
    const headers = { ...(n.headers ?? {}) };
    if (n.retryAfter !== undefined) headers["Retry-After"] = String(n.retryAfter);
    if (n.signIn) {
      return { status: n.status ?? 203, text: SIGN_IN_PAGE, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } };
    }
    return { status: n.status ?? 200, body: n.body, headers };
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://mock.invalid");
    const seg = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";
    let body;
    try {
      body = await readJson(req);
    } catch {
      return write(res, badRequest("The request body is not valid JSON."));
    }

    if (seg[0] === "__mock") return write(res, control(method, seg.slice(1), body));

    const auth = authScheme(req.headers.authorization);
    const entry = {
      method,
      path: url.pathname,
      query: Object.fromEntries([...url.searchParams].filter(([k]) => k !== "api-version")),
      apiVersion: url.searchParams.get("api-version") ?? undefined,
      auth: auth.scheme,
      body,
    };
    state.log.push(entry);
    const out = (r) => {
      entry.status = r.status;
      return write(res, r);
    };

    const injected = takeInjected(method, url.pathname);
    if (injected) return out(injected);

    if (!auth.ok) return out({ status: 401, headers: { "WWW-Authenticate": "Bearer" }, text: "" });

    const org = state.orgs.get((seg[0] ?? "").toLowerCase());
    if (!org) return out(notFound(`TF400813: organization ${seg[0]} was not found.`));

    const match = matchRoute(method, seg.slice(1));
    if (!match) return out(notFound(`The resource ${method} ${url.pathname} is not in the mock. Add it to an area module.`));
    entry.area = match.route.area;

    const want = versions[match.route.area];
    const got = requestedVersion(url, req);
    if (got === undefined) {
      return out(error(400, `No api-version was supplied for the "${method}" request. The documented version for this resource is ${want}.`, "VssVersionNotSpecifiedException"));
    }
    if (got !== want) {
      return out(error(400, `The api-version ${got} is not the documented version ${want} for this resource.`, "VssInvalidApiVersionException"));
    }

    const ctx = { ...ctxBase, org, params: match.params, query: url.searchParams, body, route: match.route, pageSize: state.pageSize[match.route.area] ?? 0 };
    return out(match.route.handle(ctx));
  }

  return { handle, reset, state: () => state };
}

function write(res, r) {
  const headers = { ...(r.headers ?? {}) };
  let payload = "";
  if (r.text !== undefined) payload = r.text;
  else if (r.body !== undefined && r.status !== 204) {
    payload = JSON.stringify(r.body);
    headers["Content-Type"] ??= "application/json; charset=utf-8";
  }
  res.writeHead(r.status, headers);
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (data === "") return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

/** Start the mock on a free localhost port. Resolves once it is listening. */
export async function startMock(options = {}) {
  const mock = createMock(options);
  const server = createServer((req, res) => {
    mock.handle(req, res).catch((err) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: `mock error: ${err instanceof Error ? err.message : String(err)}` }));
    });
  });
  await new Promise((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  async function call(method, path, body) {
    const res = await fetch(`${url}/__mock/${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new Error(`mock control ${method} ${path} returned ${res.status}: ${text}`);
    return parsed;
  }

  return {
    url,
    port,
    tokens: { ...MOCK_TOKENS, ...(options.tokens ?? {}) },
    control: {
      reset: (seed) => call("POST", "reset", seed),
      seed: (seed) => call("POST", "seed", seed),
      change: (change) => call("POST", "change", change),
      next: (reply) => call("POST", "next", reply),
      paginate: (area, pageSize) => call("POST", "paginate", { area, pageSize }),
      log: () => call("GET", "log"),
      clearLog: () => call("DELETE", "log"),
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8189);
  startMock({ port }).then((m) => {
    console.log(`mock Azure DevOps listening on ${m.url} (bearer token: ${m.tokens.bearer}, PAT: ${m.tokens.pat})`);
  });
}
