/**
 * The variable-groups cycle, through the built CLI against the mock.
 * Part of the hermetic suite; `just e2e` builds first.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createRequestBudget } from "../src/auth/budget.js";
import { createClient } from "../src/auth/client.js";
import { API_URL_ENV } from "../src/auth/options.js";
import { Secret } from "../src/auth/secret.js";
import { getVariableGroup, listVariableGroups } from "../src/cycles/_variable-groups.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const KEY = "key-value-that-must-not-print-1f3a";
const KEY2 = "rotated-value-that-must-not-print-9c2d";

let mock: RunningMock;

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` (just e2e does) before the hermetic suite`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

const policy = (owned: string, variables = "              LOG: { value: info }\n              API_KEY: { secret: true }", extra = "") => `
orgs:
  acme:
${owned}    projects:
      Platform:
        variableGroups:
          app:
            description: App settings
${extra}            variables:
${variables}
`;

const ARGS = ["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--cycles", "variable-groups"];

function dirWith(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-vg-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function cli(extra: string[], cwd: string, secrets: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url, ...secrets };
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...ARGS, ...extra], { env, cwd });
    return { code: 0, stdout, stderr, all: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", all: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

const groups = () =>
  listVariableGroups(createClient({ organization: "acme", auth: "bearer", token: new Secret(mock.tokens.bearer), apiUrl: mock.url }), "Platform", createRequestBudget(10));
const stored = async () => (await mock.control.change({ area: "variableGroups", org: "acme", project: "Platform", group: "app", read: true })) as unknown as { secrets: Record<string, string>; secretWrites: number };

const ENV = { AZDO_SECRET_APP_API_KEY: KEY };

describe("variable-groups against the mock", () => {
  it("dry run shows the plan and writes nothing; apply makes it; a second dry run is empty; no secret is printed", async () => {
    const cwd = dirWith(policy(""));
    await mock.control.clearLog();
    const dry = await cli([], cwd, ENV);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("project:acme/Platform variable-groups: create variable-group app");
    expect(dry.stdout).toContain("secret");
    expect((await mock.control.log()).map((e) => e.method)).not.toContain("POST");
    expect(await groups()).toEqual([]);

    const applied = await cli(["--mode", "apply"], cwd, ENV);
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain("variable-groups: applied 1, failed 0");
    const [g] = await groups();
    expect(g.variables).toEqual({ LOG: { value: "info" }, API_KEY: { value: null, isSecret: true } });
    expect(await stored()).toMatchObject({ secrets: { API_KEY: KEY }, secretWrites: 1 });

    const again = await cli([], cwd, ENV);
    expect(again.stdout).toContain("variable-groups: no changes");
    for (const r of [dry, applied, again]) expect(r.all).not.toContain(KEY);
  });

  it("an out-of-band change shows as drift and the next apply corrects it without rewriting the secret", async () => {
    const cwd = dirWith(policy(""));
    expect((await cli(["--mode", "apply"], cwd, ENV)).code).toBe(0);
    await mock.control.change({ area: "variableGroups", org: "acme", project: "Platform", group: "app", set: { description: "changed" }, variables: { LOG: { value: "debug" }, OTHER: { value: "mine" } } });

    const dry = await cli([], cwd);
    expect(dry.stdout).toContain('update variable-group app description: "changed" -> "App settings"');
    expect(dry.stdout).toContain('update variable app/LOG value: "debug" -> "info"');
    expect(dry.stdout).not.toContain("OTHER");

    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    const [g] = await groups();
    expect(g.description).toBe("App settings");
    expect(g.variables?.LOG).toEqual({ value: "info" });
    // The undeclared variable and the secret both survived the whole-group PUT.
    expect(g.variables?.OTHER).toEqual({ value: "mine" });
    expect(await stored()).toMatchObject({ secrets: { API_KEY: KEY }, secretWrites: 1 });
    expect((await cli([], cwd)).stdout).toContain("no changes");
  });

  it("deletes an undeclared variable only when owned lists variable, and an undeclared group only with variable-group", async () => {
    expect((await cli(["--mode", "apply"], dirWith(policy("")), ENV)).code).toBe(0);
    await mock.control.change({ area: "variableGroups", org: "acme", project: "Platform", group: "app", variables: { OTHER: { value: "x" } } });

    const keep = await cli(["--mode", "apply"], dirWith(policy("")));
    expect(keep.code).toBe(0);
    expect((await groups())[0].variables).toHaveProperty("OTHER");

    const del = await cli(["--mode", "apply", "--removal-cap-fraction", "1"], dirWith(policy("    owned: [variable]\n")));
    expect(del.stdout).toContain("delete variable app/OTHER");
    expect((await groups())[0].variables).not.toHaveProperty("OTHER");
    expect((await groups())[0].variables).toHaveProperty("API_KEY");

    // A group the policy does not name: removed only when owned lists variable-group.
    await mock.control.change({ area: "variableGroups", org: "acme", project: "Platform", create: { name: "stray", variables: { a: { value: "1" } } } });
    expect((await cli(["--mode", "apply"], dirWith(policy("    owned: [variable]\n")))).code).toBe(0);
    expect((await groups()).map((x) => x.name).sort()).toEqual(["app", "stray"]);
    const gone = await cli(["--mode", "apply", "--removal-cap-fraction", "1"], dirWith(policy("    owned: [variable-group]\n")));
    expect(gone.code).toBe(0);
    expect((await groups()).map((x) => x.name)).toEqual(["app"]);
  });

  it("a create with a missing secret fails naming the environment variable and writes nothing", async () => {
    const r = await cli(["--mode", "apply"], dirWith(policy("")));
    expect(r.code).not.toBe(0);
    expect(r.all).toContain("AZDO_SECRET_APP_API_KEY");
    expect(await groups()).toEqual([]);
  });

  it("rotate rewrites the secret from the environment, and the value is never printed", async () => {
    const cwd = dirWith(policy(""));
    expect((await cli(["--mode", "apply"], cwd, ENV)).code).toBe(0);
    const rot = dirWith(policy("", "              LOG: { value: info }\n              API_KEY: { secret: true, rotate: true }"));
    const r = await cli(["--mode", "apply"], rot, { AZDO_SECRET_APP_API_KEY: KEY2 });
    expect(r.code).toBe(0);
    expect(r.all).not.toContain(KEY2);
    expect(await stored()).toMatchObject({ secrets: { API_KEY: KEY2 }, secretWrites: 2 });
  });

  it("a Key Vault linked group is reported as a warning and left alone", async () => {
    await mock.control.change({ area: "variableGroups", org: "acme", project: "Platform", create: { name: "vault", type: "AzureKeyVault", variables: { s: { value: "v", isSecret: true } } } });
    const yaml = `
orgs:
  acme:
    owned: [variable-group, variable]
    projects:
      Platform:
        variableGroups:
          vault:
            variables:
              s: { value: other }
`;
    const r = await cli(["--mode", "apply"], dirWith(yaml));
    expect(r.code).toBe(0);
    expect(r.all).toContain("variable-groups: warning: variable group 'vault' has type 'AzureKeyVault'");
    const [g] = await groups();
    expect(g.name).toBe("vault");
    expect(g.variables?.s).toEqual({ value: null, isSecret: true });
  });

  it("shares a group with another project", async () => {
    const cwd = dirWith(policy("", "              LOG: { value: info }", "            sharedWith: [Data]\n"));
    expect((await cli(["--mode", "apply"], cwd)).code).toBe(0);
    expect((await stored()).secrets).toEqual({});
    const [listed] = await groups();
    // The list returns the references as null, as the service does; the read by id carries them.
    expect(listed.variableGroupProjectReferences).toBeNull();
    const g = await getVariableGroup(createClient({ organization: "acme", auth: "bearer", token: new Secret(mock.tokens.bearer), apiUrl: mock.url }), "Platform", listed.id, createRequestBudget(10));
    expect(g.variableGroupProjectReferences?.map((r) => r.projectReference?.name).sort()).toEqual(["Data", "Platform"]);
    expect((await cli([], cwd)).stdout).toContain("no changes");
  });
});
