/**
 * The drift reader (INTENTIUS/chant#5609): what it returns for an organization
 * that differs from the policy, one that matches, a scope that fails and a
 * connection that is missing or refused, checked against chant's drift-reader
 * schema and drift line codec. The organization is the stateful mock.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import Ajv2020 from "ajv/dist/2020.js";
import { decodeDriftLine, type DriftLine, type DriftRecord } from "@intentius/chant/drift-record";
import type { DriftReaderInput, DriftReaderOutput } from "@intentius/chant/workspace/drift-reader";
import { clientFromConnection } from "../auth/client.js";
import { API_URL_ENV } from "../auth/options.js";
import { CYCLE_REGISTRY } from "../cycles/registry.js";
import { readGovernance } from "../graph/reader.js";
import { loadGovernanceConfig } from "../config/load.js";
import { startMock, type RunningMock } from "../../e2e/mock-azure-devops/server.mjs";
import { driftAttributes, governanceDrift, readGovernanceDrift } from "./reader.js";

const require = createRequire(import.meta.url);
const readSchema = (id: string) => JSON.parse(readFileSync(require.resolve(id), "utf-8"));
const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(readSchema("@intentius/chant/workspace/drift.schema.json"));
const validateOutput = ajv.compile(readSchema("@intentius/chant/workspace/drift-reader.schema.json"));

const at = "2026-11-14T09:00:00.000Z";

let mock: RunningMock;
beforeAll(async () => {
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

const env = () => ({ AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url });

function memberDir(policy: string, file = "governance.yml"): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-drift-"));
  writeFileSync(join(dir, file), policy);
  return dir;
}

/** The mock holds Platform (api, web on trunk) and Data (pipelines). Platform's description and api's default branch differ. */
const POLICY = `orgs:
  acme:
    projects:
      Platform:
        description: Platform team
        repos:
          api:
            defaultBranch: release
          web:
            defaultBranch: trunk
      Data:
        description: Data pipelines
`;

const CLEAN_POLICY = `orgs:
  acme:
    projects:
      Platform:
        description: Platform services
        repos:
          web:
            defaultBranch: trunk
      Data:
        description: Data pipelines
`;

function input(dir: string, extra: Partial<DriftReaderInput> = {}): DriftReaderInput {
  return { dir, config: { dir, file: "governance.yml" }, member: "ado", observedAt: at, ...extra };
}

/** The output, checked the way chant checks it: the schema, then each line through the codec. */
function checked(out: DriftReaderOutput): DriftLine[] {
  expect(validateOutput(out), JSON.stringify(validateOutput.errors)).toBe(true);
  if (!("lines" in out)) throw new Error(`refused: ${JSON.stringify(out)}`);
  for (const line of out.lines) expect(decodeDriftLine(JSON.stringify(line))).toEqual(line);
  return out.lines;
}

const recordsOf = (lines: DriftLine[]): DriftRecord[] =>
  lines.filter((l) => l.type === "drift-record").map(({ type: _t, ...r }) => r as DriftRecord);

const writes = async () => ((await mock.control.log()) as Array<{ method: string }>).filter((e) => e.method !== "GET");

describe("readGovernanceDrift against the mock", () => {
  test("gives one record per graph node, drifted where the organization differs and in-sync where it matches", async () => {
    const dir = memberDir(POLICY);
    const lines = checked(await readGovernanceDrift(input(dir), { env: env() }));
    const records = recordsOf(lines);

    expect(lines[0]).toMatchObject({ type: "drift-start", member: "ado", engine: "warden", read: "live-read", at });
    expect(lines.at(-1)).toMatchObject({ type: "drift-settle", counts: { drifted: 2, "in-sync": 3, "not-observed": 0 } });
    expect(Object.fromEntries(records.map((r) => [r.address, r.status]))).toEqual({
      "org/acme": "in-sync",
      "project/acme/Platform": "drifted",
      "repo/acme/Platform/api": "drifted",
      "repo/acme/Platform/web": "in-sync",
      "project/acme/Data": "in-sync",
    });
    expect(records.find((r) => r.address === "project/acme/Platform")?.attributes).toEqual([
      { path: "project[#Platform].description", before: "Platform team", after: "Platform services" },
    ]);
    expect(records.every((r) => r.member === "ado" && r.observedAt === at && r.engine === "warden" && r.node === null)).toBe(true);
    expect(records[0].evidence).toMatchObject({ tool: "azure-devops-warden", command: "reconcile --mode dry-run" });
    expect(await writes()).toEqual([]);
  });

  test("every record's address is a node of the graph IR of the same policy", async () => {
    const dir = memberDir(POLICY);
    const graph = readGovernance(await loadGovernanceConfig(join(dir, "governance.yml"))).nodes.map((n) => n.id);
    const records = recordsOf(checked(await readGovernanceDrift(input(dir), { env: env() })));
    expect(records.filter((r) => r.status === "drifted").length).toBeGreaterThan(0);
    for (const r of records) expect(graph, r.address).toContain(r.address);
    expect(records.map((r) => r.address).sort()).toEqual([...graph].sort());
  });

  test("reports every node in-sync for an organization that matches", async () => {
    const lines = checked(await readGovernanceDrift(input(memberDir(CLEAN_POLICY)), { env: env() }));
    expect(new Set(recordsOf(lines).map((r) => r.status))).toEqual(new Set(["in-sync"]));
    expect(lines.at(-1)).toMatchObject({ type: "drift-settle", counts: { drifted: 0, "not-observed": 0 } });
  });

  test("runs every registered cycle, whatever it is called", async () => {
    const seen: string[] = [];
    const cycles = Object.values(CYCLE_REGISTRY).map((c) => ({ ...c, fetchLive: (...a: Parameters<typeof c.fetchLive>) => (seen.push(c.name), c.fetchLive(...a)) }));
    checked(await readGovernanceDrift(input(memberDir(CLEAN_POLICY)), { env: env(), cycles }));
    expect(seen).toEqual(expect.arrayContaining(["projects", "repos"]));
  });

  test("a cycle that fails gives not-observed records, never a clean read", async () => {
    // Ghost is declared and absent: the projects cycle cannot find it, and it reads the whole organization.
    const policy = `${CLEAN_POLICY}      Ghost:\n        repos:\n          x: {}\n`;
    const records = recordsOf(checked(await readGovernanceDrift(input(memberDir(policy)), { env: env() })));
    const status = Object.fromEntries(records.map((r) => [r.address, r.status]));
    expect(status["repo/acme/Ghost/x"]).toBe("not-observed");
    expect(status["repo/acme/Platform/web"]).toBe("not-observed");
    expect(records.some((r) => r.status === "in-sync")).toBe(false);
    expect(records.find((r) => r.address === "repo/acme/Ghost/x")?.unobserved).toMatchObject({ reason: "read-failed", detail: expect.stringContaining("Ghost") });
  });

  test("reads one declared node alone with --resource, and refuses an undeclared one", async () => {
    const dir = memberDir(POLICY);
    const lines = checked(await readGovernanceDrift(input(dir, { resource: "repo/acme/Platform/api" }), { env: env() }));
    expect(lines[0]).toMatchObject({ type: "drift-start", resource: "repo/acme/Platform/api", expected: ["repo/acme/Platform/api"] });
    expect(recordsOf(lines).map((r) => [r.address, r.status])).toEqual([["repo/acme/Platform/api", "drifted"]]);
    expect(await readGovernanceDrift(input(dir, { resource: "repo/acme/Platform/nope" }), { env: env() })).toEqual({
      refused: { code: "no-drift-read", message: expect.stringContaining("declares no repo/acme/Platform/nope") },
    });
  });

  test("accepts a .ts policy", async () => {
    const dir = memberDir(`export default { orgs: { acme: { projects: { Data: { description: "Data pipelines" } } } } };\n`, "governance.ts");
    const lines = checked(await readGovernanceDrift({ ...input(dir), config: { dir, file: "governance.yml" } }, { env: env() }));
    expect(recordsOf(lines).map((r) => [r.address, r.status])).toEqual([
      ["org/acme", "in-sync"],
      ["project/acme/Data", "in-sync"],
    ]);
  });

  test("uses the variables and auth mode the kind's config names", async () => {
    const dir = memberDir(CLEAN_POLICY);
    const config = { dir, file: "governance.yml", tokenEnv: "MY_PAT", orgEnv: "MY_ORG", auth: "pat" };
    const lines = checked(await readGovernanceDrift(input(dir, { config }), { env: { MY_PAT: mock.tokens.pat, MY_ORG: "acme", [API_URL_ENV]: mock.url } }));
    expect(recordsOf(lines).every((r) => r.status === "in-sync")).toBe(true);
  });

  test("takes the organization from the policy when it declares one and no variable is set", async () => {
    checked(await readGovernanceDrift(input(memberDir(CLEAN_POLICY)), { env: env() }));
    const two = `${CLEAN_POLICY}  globex: {}\n`;
    expect(await readGovernanceDrift(input(memberDir(two)), { env: env() })).toEqual({
      refused: { code: "no-drift-read", message: expect.stringContaining("--org-env names AZDO_ORG") },
    });
  });
});

describe("refusals", () => {
  const refused = (out: DriftReaderOutput) => {
    expect(validateOutput(out), JSON.stringify(validateOutput.errors)).toBe(true);
    return out;
  };

  test("a missing token or an unset variable is no-drift-read, and nothing is sent", async () => {
    const dir = memberDir(CLEAN_POLICY);
    for (const e of [{ [API_URL_ENV]: mock.url }, { AZDO_TOKEN: " ", [API_URL_ENV]: mock.url }]) {
      expect(refused(await readGovernanceDrift(input(dir), { env: e }))).toEqual({
        refused: { code: "no-drift-read", message: expect.stringContaining("AZDO_TOKEN, which is not set or is empty") },
      });
    }
    expect(await mock.control.log()).toEqual([]);
  });

  test("an organization the policy does not declare is no-drift-read", async () => {
    const out = await readGovernanceDrift(input(memberDir(CLEAN_POLICY)), { env: { ...env(), AZDO_ORG: "other" } });
    expect(refused(out)).toEqual({ refused: { code: "no-drift-read", message: expect.stringContaining("declares no organization named 'other'") } });
  });

  test("a token the organization turns away is no-drift-read, not a clean read", async () => {
    const out = await readGovernanceDrift(input(memberDir(CLEAN_POLICY)), { env: { ...env(), AZDO_TOKEN: "wrong" } });
    expect(refused(out)).toEqual({ refused: { code: "no-drift-read", message: expect.stringContaining("acme could not be read") } });
  });

  test("an organization that cannot be reached is no-drift-read", async () => {
    const dir = memberDir(CLEAN_POLICY);
    const out = await readGovernanceDrift(input(dir), {
      env: env(),
      createClient: (c) => {
        return clientFromConnection(c, { fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch, maxRetries: 0 });
      },
    });
    expect(refused(out)).toEqual({ refused: { code: "no-drift-read", message: expect.stringContaining("acme could not be read") } });
  });

  test("a policy that does not load, or is absent, is no-drift-read", async () => {
    expect(refused(await readGovernanceDrift(input(memberDir("orgs: {acme: [unclosed\n")), { env: env() }))).toEqual({
      refused: { code: "no-drift-read", message: expect.stringContaining("policy does not load") },
    });
    expect(refused(await readGovernanceDrift(input(memberDir("orgs:\n  acme:\n    projcts: {}\n")), { env: env() }))).toEqual({
      refused: { code: "no-drift-read", message: expect.stringContaining("projcts") },
    });
    expect(refused(await readGovernanceDrift(input(mkdtempSync(join(tmpdir(), "adw-drift-"))), { env: env() }))).toEqual({
      refused: { code: "no-drift-read", message: expect.stringContaining("has no governance policy") },
    });
  });

  test("a read or stack it has not got is read-unsupported", async () => {
    const dir = memberDir(CLEAN_POLICY);
    expect(await readGovernanceDrift(input(dir, { read: "state" }), { env: env() })).toEqual({ refused: { code: "read-unsupported", message: expect.any(String) } });
    expect(await readGovernanceDrift(input(dir, { stack: "prod" }), { env: env() })).toEqual({ refused: { code: "read-unsupported", message: expect.any(String) } });
  });
});

describe("governanceDrift", () => {
  const policy = { orgs: { acme: { projects: { Platform: { repos: { api: {} } }, Data: { repos: { pipelines: {} } } } } } };
  const update = (resourceType: string, key: string) => ({ kind: "update" as const, resourceType, key, fields: [{ field: "x", before: 1, after: 2 }] });

  test("places a change on the node it belongs to, through the graph ids", () => {
    const { records } = governanceDrift({
      member: "ado",
      observedAt: at,
      policy,
      changeSets: [
        { org: "org:acme", entries: [update("project", "Platform")] },
        { org: "project:acme/Platform", entries: [update("repo", "api"), update("pipeline-settings", "Platform")] },
      ],
    });
    const by = Object.fromEntries(records.map((r) => [r.address, r.attributes?.map((a) => a.path)]));
    expect(by["project/acme/Platform"]?.sort()).toEqual(["pipeline-settings[#Platform].x", "project[#Platform].x"]);
    expect(by["repo/acme/Platform/api"]).toEqual(["repo[#api].x"]);
    expect(by["project/acme/Data"]).toBeUndefined();
  });

  test("a failed project scope leaves that project's nodes not-observed and the rest in-sync", () => {
    const { records } = governanceDrift({
      member: "ado",
      observedAt: at,
      policy,
      changeSets: [],
      errored: [{ name: "repos", org: "project:acme/Platform", stage: "fetchLive", error: "GET Platform/_apis/git/repositories returned 500" }],
    });
    expect(Object.fromEntries(records.map((r) => [r.address, r.status]))).toEqual({
      "org/acme": "in-sync",
      "project/acme/Platform": "not-observed",
      "repo/acme/Platform/api": "not-observed",
      "project/acme/Data": "in-sync",
      "repo/acme/Data/pipelines": "in-sync",
    });
  });

  test("a failed organization scope leaves every node of the organization not-observed", () => {
    const { records } = governanceDrift({
      member: "ado",
      observedAt: at,
      policy,
      changeSets: [],
      errored: [{ name: "projects", org: "org:acme", stage: "fetchLive", error: "boom" }],
    });
    expect(new Set(records.map((r) => r.status))).toEqual(new Set(["not-observed"]));
  });

  test("a failure next to drift in the same node keeps the drift and says what was not read", () => {
    const { records } = governanceDrift({
      member: "ado",
      observedAt: at,
      policy,
      changeSets: [{ org: "project:acme/Platform", entries: [update("repo", "api")] }],
      errored: [{ name: "repos", org: "project:acme/Platform", stage: "fetchLive", error: "boom" }],
    });
    expect(records.find((r) => r.address === "repo/acme/Platform/api")).toMatchObject({ status: "drifted", attributesUnobserved: { reason: "read-failed" } });
  });

  test("a deferred cycle leaves the nodes without drift not-observed", () => {
    const { records } = governanceDrift({ member: "ado", observedAt: at, policy, changeSets: [], deferred: { skippedCycles: ["repos"], skippedEntries: [] } });
    expect(new Set(records.map((r) => r.status))).toEqual(new Set(["not-observed"]));
    expect(records[0].unobserved).toEqual({ reason: "not-reached", detail: "deferred by the request budget: repos" });
  });

  test("a change under a node the graph does not draw is a record of its own", () => {
    const { records } = governanceDrift({
      member: "ado",
      observedAt: at,
      policy,
      changeSets: [{ org: "project:acme/Platform", entries: [{ kind: "delete", resourceType: "repo", key: "old", before: { name: "old" } }] }],
    });
    expect(records.find((r) => r.address === "repo/acme/Platform/old")).toMatchObject({ status: "drifted", attributes: [{ path: "repo[#old]", after: { name: "old" } }] });
  });
});

describe("driftAttributes", () => {
  test("an update gives one attribute per field, declared before and live after", () => {
    expect(driftAttributes({ kind: "update", resourceType: "repo", key: "api", fields: [{ field: "defaultBranch", before: "refs/heads/trunk", after: "refs/heads/main" }] })).toEqual([
      { path: "repo[#api].defaultBranch", before: "refs/heads/main", after: "refs/heads/trunk" },
    ]);
  });

  test("a create carries the declared value, a delete the live one", () => {
    expect(driftAttributes({ kind: "create", resourceType: "project", key: "Fresh", after: { name: "Fresh" } })).toEqual([{ path: "project[#Fresh]", before: { name: "Fresh" } }]);
    expect(driftAttributes({ kind: "delete", resourceType: "repo", key: "old", before: { name: "old" } })).toEqual([{ path: "repo[#old]", after: { name: "old" } }]);
  });

  test("a secret field or a secret-bearing type shows no value", () => {
    expect(driftAttributes({ kind: "update", resourceType: "repo", key: "api", fields: [{ field: "apiKey", before: "live-secret", after: "declared-secret" }] })).toEqual([
      { path: "repo[#api].apiKey", sensitive: true },
    ]);
    expect(driftAttributes({ kind: "create", resourceType: "variable-group", key: "build", after: { variables: { A: "s3cret" } } })).toEqual([
      { path: "variable-group[#build]", sensitive: true },
    ]);
    const nested = driftAttributes({ kind: "create", resourceType: "repo", key: "x", after: { name: "x", token: "s3cret" } });
    expect(JSON.stringify(nested)).not.toContain("s3cret");
    expect(JSON.stringify(nested)).toContain("[sensitive]");
  });
});
