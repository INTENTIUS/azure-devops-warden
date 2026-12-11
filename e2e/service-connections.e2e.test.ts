/**
 * The `service-connections` cycle against the mock, through the built CLI:
 * dry run shows the plan, apply makes it, a second dry run is empty, an
 * out-of-band change shows as drift that the next apply corrects, and a delete
 * happens only when the organization owns `service-connection`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let mock: RunningMock;
beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` first`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-connections-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function reconcile(cwd: string, mode: "dry-run" | "apply", extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url, ...extraEnv };
  const args = [CLI, "reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--mode", mode, "--cycles", "service-connections", ...extraArgs];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

type Logged = { method: string; path: string; query: Record<string, string>; body?: unknown };
const writes = async () => ((await mock.control.log()) as Logged[]).filter((e) => e.method !== "GET");
/** The mock's ids; a plan never prints one. */
const MOCK_ID = /00000000-0000-4000-8000-[0-9a-f]{12}/;

const FEDERATED = `
orgs:
  acme:
    projects:
      Platform:
        serviceConnections:
          azure-prod:
            type: azurerm
            url: https://management.azure.com/
            description: Production deploys
            authorization:
              scheme: WorkloadIdentityFederation
              parameters:
                tenantid: 1272a66f-e2e8-4e88-ab43-487409186c3f
                serviceprincipalid: 5d6a1c4a-0000-4000-8000-000000000000
            data:
              subscriptionId: sub-1
            sharedWith: [Data]
`;

describe("service-connections cycle", () => {
  it("dry run plans, apply makes it, a second dry run is empty, drift is corrected", async () => {
    const cwd = policyDir(FEDERATED);
    const plan = await reconcile(cwd, "dry-run");
    expect(plan.code).toBe(0);
    expect(plan.stdout).toContain("project:acme/Platform service-connections: create service-connection azure-prod");
    expect(plan.stdout + plan.stderr).not.toMatch(MOCK_ID);
    expect(await writes()).toEqual([]);

    const applied = await reconcile(cwd, "apply");
    expect(applied.stderr).toBe("");
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("applied 1, failed 0");
    expect((await writes()).map((w) => w.method)).toEqual(["POST"]);
    expect((await reconcile(cwd, "dry-run")).stdout).toContain("project:acme/Platform service-connections: no changes");

    await mock.control.change({ area: "serviceEndpoints", org: "acme", project: "Platform", endpoint: "azure-prod", set: { url: "https://elsewhere.invalid/", parameters: { tenantid: "other" } } });
    const drift = await reconcile(cwd, "dry-run");
    expect(drift.stdout).toContain('url: "https://elsewhere.invalid/" -> "https://management.azure.com/"');
    expect(drift.stdout).toContain("authorization.parameters.tenantid");
    expect((await reconcile(cwd, "apply")).code).toBe(0);
    expect((await reconcile(cwd, "dry-run")).stdout).toContain("no changes");
  });

  it("adds and removes project references through sharedWith", async () => {
    const cwd = policyDir(FEDERATED);
    expect((await reconcile(cwd, "apply")).code).toBe(0);
    const listed = async (project: string) =>
      ((await (await fetch(`${mock.url}/acme/${project}/_apis/serviceendpoint/endpoints?api-version=7.1`, { headers: { Authorization: `Bearer ${mock.tokens.bearer}` } })).json()) as { count: number }).count;
    expect(await listed("Data")).toBe(1);

    const unshare = policyDir(FEDERATED.replace("sharedWith: [Data]", "sharedWith: []"));
    const plan = await reconcile(unshare, "dry-run");
    expect(plan.stdout).toContain('sharedWith: ["Data"] -> []');
    await mock.control.clearLog();
    expect((await reconcile(unshare, "apply")).code).toBe(0);
    expect(await listed("Data")).toBe(0);
    const del = (await writes()).find((w) => w.method === "DELETE")!;
    expect(del.query.projectIds).toBeDefined();
    expect(del.query).not.toHaveProperty("deep");

    expect((await reconcile(cwd, "apply")).code).toBe(0);
    expect(await listed("Data")).toBe(1);
  });

  it("creates a connection with a secret from AZDO_SECRET_<NAME>, never prints it, and never rewrites it", async () => {
    const SECRET = "s3cr3t-value-123";
    const cwd = policyDir(`
orgs:
  acme:
    projects:
      Platform:
        serviceConnections:
          registry-pull:
            type: generic
            url: https://registry.example.invalid
            authorization:
              scheme: UsernamePassword
              parameters:
                username: bot
            secretParameters: [password]
`);
    const dry = await reconcile(cwd, "dry-run");
    expect(dry.stdout).toContain("cannot be created until AZDO_SECRET_REGISTRY_PULL is set");

    const missing = await reconcile(cwd, "apply");
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain("AZDO_SECRET_REGISTRY_PULL");
    expect(await writes()).toEqual([]);

    const env = { AZDO_SECRET_REGISTRY_PULL: SECRET };
    const part = await reconcile(cwd, "dry-run", env, ["--plan-json", "plan.json"]);
    expect(part.code).toBe(0);
    expect(part.stdout + part.stderr).not.toContain(SECRET);
    expect(readFileSync(join(cwd, "plan.json"), "utf-8")).not.toContain(SECRET);
    const applied = await reconcile(cwd, "apply", env);
    expect(applied.code).toBe(0);
    expect(applied.stdout + applied.stderr).not.toContain(SECRET);
    const stored = (await mock.control.change({ area: "serviceEndpoints", org: "acme", project: "Platform", endpoint: "registry-pull", read: true })) as { secrets: Record<string, string> };
    expect(stored.secrets.password).toBe(SECRET);

    // A later run, with the variable still set, neither plans a change nor writes the secret again.
    await mock.control.change({ area: "serviceEndpoints", org: "acme", project: "Platform", endpoint: "registry-pull", set: { parameters: { username: "drifted" } } });
    expect((await reconcile(cwd, "apply", env)).code).toBe(0);
    const after = (await mock.control.change({ area: "serviceEndpoints", org: "acme", project: "Platform", endpoint: "registry-pull", read: true })) as { secrets: Record<string, string>; secretWrites: number };
    expect(after.secretWrites).toBe(0);
    expect(after.secrets.password).toBe(SECRET);
    expect((await reconcile(cwd, "dry-run", env)).stdout).toContain("no changes");
  });

  it("deletes a connection the policy does not name only when service-connection is owned, with projectIds and no deep", async () => {
    await mock.control.change({ area: "serviceEndpoints", org: "acme", project: "Platform", create: { name: "stale", type: "generic" } });
    const plain = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        serviceConnections: {}\n");
    expect((await reconcile(plain, "apply")).stdout).toContain("no changes");
    expect(await writes()).toEqual([]);

    const owned = policyDir("orgs:\n  acme:\n    owned: [service-connection]\n    projects:\n      Platform:\n        serviceConnections: {}\n");
    expect((await reconcile(owned, "dry-run")).stdout).toContain("delete service-connection stale");
    const applied = await reconcile(owned, "apply", {}, ["--allow-guardrail-override"]);
    expect(applied.code).toBe(0);
    const del = (await writes()).filter((w) => w.method === "DELETE");
    expect(del).toHaveLength(1);
    expect(del[0]!.query.projectIds).toBeDefined();
    expect(del[0]!.query).not.toHaveProperty("deep");
    expect((await reconcile(owned, "dry-run")).stdout).toContain("no changes");
  });

  it("reports a connection that is not ready with its operationStatus, and writes nothing for it", async () => {
    await mock.control.change({
      area: "serviceEndpoints",
      org: "acme",
      project: "Platform",
      create: { name: "broken", type: "generic", isReady: false, operationStatus: { state: "Failed", statusMessage: "Tenant not found" } },
    });
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        serviceConnections:\n          broken: {}\n");
    const r = await reconcile(cwd, "dry-run");
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).toContain("warning: service connection 'broken' is not ready (operationStatus: Failed: Tenant not found)");
  });

  it("warns about the retiring issuer", async () => {
    await mock.control.change({
      area: "serviceEndpoints",
      org: "acme",
      project: "Platform",
      create: { name: "old-fed", type: "azurerm", scheme: "WorkloadIdentityFederation", parameters: { workloadIdentityFederationIssuer: "https://vstoken.dev.azure.com/abc" } },
    });
    const cwd = policyDir("orgs:\n  acme:\n    projects:\n      Platform:\n        serviceConnections:\n          old-fed: {}\n");
    const r = await reconcile(cwd, "dry-run");
    expect(r.stdout + r.stderr).toContain("retires on 2027-07-01");
  });
});
