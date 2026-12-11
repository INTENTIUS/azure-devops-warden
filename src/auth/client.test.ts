import { describe, it, expect } from "vitest";
import { BudgetExhaustedError, runReconcile, type Cycle } from "@intentius/chant/reconcile";
import { API_AREAS, type AreaKey } from "./api-versions.js";
import { createRequestBudget } from "./budget.js";
import { createClient, projectPath, type ClientOptions } from "./client.js";
import { AzureDevOpsApiError, AzureDevOpsAuthError, RequestBudgetSpentError, exitCodeOf } from "./errors.js";
import { Secret } from "./secret.js";
import { fakeClock, recordingFetch, type FakeReply, type Recorded } from "./test-helpers.js";

const TOKEN = "tok-3f9a1c-very-secret-value";

function client(handler: (rec: Recorded, i: number) => FakeReply, extra: Partial<ClientOptions> = {}) {
  const f = recordingFetch(handler);
  const clock = fakeClock();
  const c = createClient({ organization: "acme", auth: "bearer", token: new Secret(TOKEN), fetchImpl: f.fn, clock, ...extra });
  return { c, calls: f.calls, clock };
}

const page = (items: unknown[]) => ({ count: items.length, value: items });

describe("request URLs and api-version", () => {
  it("sends every request to its area's host with the api-version from the table", async () => {
    const { c, calls } = client(() => ({ body: page([]) }));
    const budget = createRequestBudget(100);
    const areas = Object.keys(API_AREAS) as AreaKey[];
    for (const area of areas) await c.get(area, projectPath("Platform", "_apis/anything"), budget);
    await c.list("projects", "_apis/projects", budget);
    await c.send("PATCH", "repositories", projectPath("Platform", "_apis/git/repositories/1"), { name: "x" }, budget);

    expect(calls.length).toBe(areas.length + 2);
    const expected = [...areas, "projects", "repositories"] as AreaKey[];
    calls.forEach((call, i) => {
      const row = API_AREAS[expected[i]];
      expect(call.url.searchParams.getAll("api-version")).toEqual([row.version]);
      expect(call.url.protocol).toBe("https:");
      expect(call.url.pathname.startsWith("/acme/")).toBe(true);
    });
  });

  it("escapes the project segment and keeps caller query parameters", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.get("repositories", projectPath("My Project", "_apis/git/repositories"), createRequestBudget(5), { includeHidden: true });
    expect(calls[0].url.pathname).toBe("/acme/My%20Project/_apis/git/repositories");
    expect(calls[0].url.searchParams.get("includeHidden")).toBe("true");
  });

  it("points every host at apiUrl when one is given", async () => {
    const { c, calls } = client(() => ({ body: {} }), { apiUrl: "http://127.0.0.1:9999" });
    await c.get("projects", "_apis/projects", createRequestBudget(5));
    expect(calls[0].url.origin).toBe("http://127.0.0.1:9999");
  });
});

describe("auth headers", () => {
  it("bearer sends Authorization: Bearer <token>", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    await c.get("projects", "_apis/projects", createRequestBudget(5));
    expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].headers["X-TFS-FedAuthRedirect"]).toBe("Suppress");
  });

  it("pat sends Basic with an empty user name", async () => {
    const { c, calls } = client(() => ({ body: {} }), { auth: "pat" });
    await c.get("projects", "_apis/projects", createRequestBudget(5));
    const header = calls[0].headers.Authorization;
    expect(header.startsWith("Basic ")).toBe(true);
    expect(Buffer.from(header.slice(6), "base64").toString()).toBe(`:${TOKEN}`);
  });
});

describe("auth failures", () => {
  for (const [label, reply] of [
    ["401", { status: 401, body: { message: `token ${TOKEN} rejected` } }],
    ["403", { status: 403, body: { message: "TF400813: not authorized" } }],
    ["203 with a sign-in page", { status: 203, headers: { "content-type": "text/html; charset=utf-8" }, body: "<!DOCTYPE html><html><title>Sign in</title></html>" }],
    ["302 to the sign-in page", { status: 302, headers: { location: "https://spsprodcus5.vssps.visualstudio.com/_signin?realm=dev.azure.com&reply_to=https%3A%2F%2Fdev.azure.com%2Facme" } }],
  ] as const) {
    it(`${label} is one error naming the organization, exit 3, without the token`, async () => {
      const { c, calls } = client(() => reply as FakeReply);
      const err = await c.get("projects", "_apis/projects", createRequestBudget(5), { secret: "q-1" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AzureDevOpsAuthError);
      const e = err as AzureDevOpsAuthError;
      expect(e.message).toContain("'acme'");
      expect(e.message).toContain("missing, expired or lacks access");
      expect(e.message).not.toContain(TOKEN);
      expect(e.message).not.toContain("q-1");
      expect(exitCodeOf(e)).toBe(3);
      expect(calls).toHaveLength(1);
    });
  }

  it("after a 401 sends nothing more and repeats the same error", async () => {
    const { c, calls } = client(() => ({ status: 401 }));
    const budget = createRequestBudget(10);
    const first = await c.get("projects", "_apis/projects", budget).catch((e: unknown) => e);
    const second = await c.get("repositories", "P/_apis/git/repositories", budget).catch((e: unknown) => e);
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
  });

  it("a redirect to the sign-in page says so, and the client sends nothing more", async () => {
    const { c, calls } = client(() => ({ status: 302, headers: { location: "https://app.vssps.visualstudio.com/_signin?realm=dev.azure.com" } }));
    const budget = createRequestBudget(10);
    const first = await c.get("projects", "_apis/projects", budget).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(AzureDevOpsAuthError);
    expect((first as AzureDevOpsAuthError).status).toBe(302);
    expect((first as Error).message).toContain("a redirect to its sign-in page (HTTP 302)");
    const second = await c.get("repositories", "P/_apis/git/repositories", budget).catch((e: unknown) => e);
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
  });

  it("a redirect anywhere else is an ordinary API error", async () => {
    const { c } = client(() => ({ status: 302, headers: { location: "https://dev.azure.com/acme/_apis/projects/moved" } }));
    const err = await c.get("projects", "_apis/projects", createRequestBudget(5)).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(AzureDevOpsAuthError);
    expect((err as Error).message).toContain("returned 302");
  });

  it("a 203 with JSON is an ordinary answer", async () => {
    const { c } = client(() => ({ status: 203, headers: { "content-type": "application/json" }, body: { ok: true } }));
    expect(await c.get("projects", "_apis/projects", createRequestBudget(5))).toEqual({ ok: true });
  });
});

describe("rate limiting", () => {
  it("waits out Retry-After on a 429 and sends the request again", async () => {
    const { c, calls, clock } = client((_r, i) => (i === 0 ? { status: 429, headers: { "Retry-After": "7" } } : { body: { id: 1 } }));
    const budget = createRequestBudget(10);
    expect(await c.get("projects", "_apis/projects/1", budget)).toEqual({ id: 1 });
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toEqual([7000]);
    expect(budget.used).toBe(2);
  });

  it("keeps a 200 that carries Retry-After and waits before the next request", async () => {
    const { c, calls, clock } = client((_r, i) => (i === 0 ? { headers: { "Retry-After": "3", "X-RateLimit-Remaining": "0" }, body: { n: 1 } } : { body: { n: 2 } }));
    const budget = createRequestBudget(10);
    expect(await c.get("projects", "_apis/projects/1", budget)).toEqual({ n: 1 });
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
    expect(c.rateLimit.remaining).toBe(0);
    expect(await c.get("projects", "_apis/projects/2", budget)).toEqual({ n: 2 });
    expect(clock.sleeps).toEqual([3000]);
    expect(calls).toHaveLength(2);
  });

  it("slows the next request when X-RateLimit-Remaining is 0 without Retry-After", async () => {
    const { c, clock } = client(() => ({ headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Limit": "200" }, body: {} }));
    const budget = createRequestBudget(10);
    await c.get("projects", "_apis/projects", budget);
    await c.get("projects", "_apis/projects", budget);
    expect(clock.sleeps).toEqual([1000]);
    expect(c.rateLimit).toMatchObject({ remaining: 0, limit: 200 });
  });

  it("gives up after a bounded number of 429s", async () => {
    const { c, calls } = client(() => ({ status: 429, headers: { "Retry-After": "1" } }), { maxRateLimitRetries: 2 });
    const err = await c.get("projects", "_apis/projects", createRequestBudget(10)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AzureDevOpsApiError);
    expect(calls).toHaveLength(3);
  });
});

describe("request budget", () => {
  it("charges the budget once per request sent", async () => {
    const { c } = client(() => ({ body: page([]) }));
    const budget = createRequestBudget(10);
    await c.get("projects", "_apis/projects", budget);
    await c.list("repositories", "P/_apis/git/repositories", budget);
    expect(budget.remaining).toBe(8);
  });

  it("a spent budget is a BudgetExhaustedError whose message names --request-budget", async () => {
    const { c, calls } = client(() => ({ body: {} }));
    const budget = createRequestBudget(1);
    await c.get("projects", "_apis/projects", budget);
    const err = await c.get("projects", "_apis/projects", budget).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestBudgetSpentError);
    expect(err).toBeInstanceOf(BudgetExhaustedError);
    expect((err as Error).message).toContain("--request-budget");
    expect(calls).toHaveLength(1);
  });

  it("chant's reconcile loop defers the work the spent budget stopped", async () => {
    const { c } = client(() => ({ body: page([{ id: "p1", name: "Platform" }]) }));
    const cycle: Cycle<typeof c, object, unknown> = {
      name: "probe",
      async fetchLive(cl, _scope, _s, budget) {
        await cl.get("projects", "_apis/projects", budget);
        return cl.get("projects", "_apis/projects", budget);
      },
      buildDesired: (cfg) => cfg,
      async apply() {},
    };
    const result = await runReconcile({
      scopes: { "org:acme": {} },
      client: c,
      cycles: [cycle],
      requestBudget: 1,
      diff: (scopeId) => ({ org: scopeId, entries: [] }),
    });
    expect(result.completed).toBe(false);
    expect(result.deferred.skippedCycles).toEqual(["probe@org:acme"]);
  });
});

describe("pagination", () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ id: `id-${i}`, name: `n${i}` }));

  it("follows x-ms-continuationtoken across a three-page fixture", async () => {
    const { c, calls } = client((rec) => {
      const tok = rec.url.searchParams.get("continuationToken");
      if (tok === null) return { body: page(items.slice(0, 3)), headers: { "x-ms-continuationtoken": "t3" } };
      if (tok === "t3") return { body: page(items.slice(3, 6)), headers: { "x-ms-continuationtoken": "t6" } };
      return { body: page(items.slice(6)) };
    });
    const got = await c.list("policyConfigurations", "P/_apis/policy/configurations", createRequestBudget(10));
    expect(got).toEqual(items);
    expect(calls.map((r) => r.url.searchParams.get("continuationToken"))).toEqual([null, "t3", "t6"]);
  });

  it("pages by $top and $skip across a three-page fixture", async () => {
    const { c, calls } = client((rec) => {
      const top = Number(rec.url.searchParams.get("$top"));
      const skip = Number(rec.url.searchParams.get("$skip"));
      return { body: page(items.slice(skip, skip + top)) };
    });
    const got = await c.list("projects", "_apis/projects", createRequestBudget(10), { pageSize: 3 });
    expect(got).toEqual(items);
    expect(calls.map((r) => r.url.searchParams.get("$skip"))).toEqual(["0", "3", "6"]);
  });

  for (const area of ["policyConfigurations", "projects", "repositories"] as const) {
    it(`a one-page list makes one request (${API_AREAS[area].paging})`, async () => {
      const { c, calls } = client(() => ({ body: page(items.slice(0, 2)) }));
      expect(await c.list(area, "P/_apis/x", createRequestBudget(10), { pageSize: 5 })).toHaveLength(2);
      expect(calls).toHaveLength(1);
    });
  }

  it("stops when a continuation token repeats", async () => {
    const { c } = client(() => ({ body: page([]), headers: { "x-ms-continuationtoken": "same" } }));
    await expect(c.list("environments", "P/_apis/distributedtask/environments", createRequestBudget(10))).rejects.toThrow(/repeated a continuation token/);
  });
});

describe("retries", () => {
  it("retries a 5xx with backoff, then reports method and path without the query string", async () => {
    const { c, calls, clock } = client(() => ({ status: 503, body: { message: "unavailable" } }), { maxRetries: 2, backoffMs: 100 });
    const err = (await c.get("projects", "_apis/projects", createRequestBudget(10), { secretish: "q-secret" }).catch((e: unknown) => e)) as AzureDevOpsApiError;
    expect(err).toBeInstanceOf(AzureDevOpsApiError);
    expect(calls).toHaveLength(3);
    expect(clock.sleeps).toEqual([100, 200]);
    expect(err.message).toContain("GET dev.azure.com/acme/_apis/projects");
    expect(err.message).not.toContain("q-secret");
    expect(err.message).not.toContain("?");
    expect(err.status).toBe(503);
    expect(exitCodeOf(err)).toBe(3);
  });

  it("retries a network error, then reports it without the token", async () => {
    const { c, calls } = client(() => {
      throw new Error(`connect ECONNREFUSED (auth ${TOKEN})`);
    }, { maxRetries: 1, backoffMs: 1 });
    const err = (await c.get("projects", "_apis/projects", createRequestBudget(10)).catch((e: unknown) => e)) as AzureDevOpsApiError;
    expect(calls).toHaveLength(2);
    expect(err.message).toContain("network error");
    expect(err.message).not.toContain(TOKEN);
  });

  it("recovers when a retry succeeds", async () => {
    const { c } = client((_r, i) => (i < 2 ? { status: 500 } : { body: { ok: 1 } }), { backoffMs: 1 });
    expect(await c.get("projects", "_apis/projects", createRequestBudget(10))).toEqual({ ok: 1 });
  });

  it("does not retry a POST", async () => {
    const { c, calls } = client(() => ({ status: 500 }), { backoffMs: 1 });
    await expect(c.send("POST", "repositories", "P/_apis/git/repositories", { name: "r" }, createRequestBudget(10))).rejects.toBeInstanceOf(AzureDevOpsApiError);
    expect(calls).toHaveLength(1);
  });

  it("a 4xx error carries the service's message with the token redacted", async () => {
    const { c } = client(() => ({ status: 400, body: { message: `bad request for ${TOKEN}` } }));
    const err = (await c.get("projects", "_apis/projects", createRequestBudget(10)).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("bad request for [redacted]");
  });
});

describe("name to id lookup", () => {
  it("resolves project and repository names once per run", async () => {
    const { c, calls } = client((rec) => {
      if (rec.url.pathname.endsWith("/_apis/projects")) return { body: page([{ id: "p-1", name: "Platform" }]) };
      return { body: page([{ id: "r-1", name: "api" }, { id: "r-2", name: "web" }]) };
    });
    const budget = createRequestBudget(10);
    expect(await c.projectId("Platform", budget)).toBe("p-1");
    expect(await c.projectId("platform", budget)).toBe("p-1");
    expect(await c.repositoryId("Platform", "api", budget)).toBe("r-1");
    expect(await c.repositoryId("Platform", "web", budget)).toBe("r-2");
    expect(calls).toHaveLength(2);
    await expect(c.repositoryId("Platform", "gone", budget)).rejects.toThrow(/repository 'gone' was not found/);
  });
});

describe("token stays out of output", () => {
  it("no error message from any failure path contains the token or its Basic encoding", async () => {
    const basic = Buffer.from(`:${TOKEN}`).toString("base64");
    const messages: string[] = [];
    for (const auth of ["bearer", "pat"] as const) {
      for (const reply of [
        { status: 401, body: TOKEN },
        { status: 403, body: TOKEN },
        { status: 203, headers: { "content-type": "text/html" }, body: `<html>${TOKEN}</html>` },
        { status: 500, body: { message: `${TOKEN} ${basic}` } },
        { status: 404, body: { message: `Bearer ${TOKEN}` } },
        { status: 200, body: "not json" },
      ] as FakeReply[]) {
        const { c } = client(() => reply, { auth, maxRetries: 0 });
        await c.get("projects", "_apis/projects", createRequestBudget(5)).catch((e: Error) => messages.push(e.message, String(e), e.stack ?? ""));
      }
    }
    expect(messages.length).toBeGreaterThan(0);
    const all = messages.join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(basic);
  });
});
