/**
 * `reconcile --plan-json` against the mock: the part reads back through
 * chant's change-set reader, and neither it nor stderr holds the token.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeChangeSet, readChangeSetPartFile } from "@intentius/chant/change-set";
import { API_URL_ENV } from "../src/auth/options.js";
import { reconcileCommand } from "../src/cli/reconcile.js";
import { runCli } from "../src/cli/run.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";
import { e2eReposCycle } from "./test-cycle.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
let mock: RunningMock;

beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` before the hermetic suite`);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        repos:
          api:
            defaultBranch: main
`;

/** `<root>/members/<name>/governance.yml`. */
function memberDir(name: string): string {
  const dir = join(mkdtempSync(join(tmpdir(), "adw-planjson-")), "members", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "governance.yml"), POLICY);
  return dir;
}

async function reconcile(args: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", ...args], {
    version: "0.0.0",
    commands: { reconcile: reconcileCommand({ cycles: { [e2eReposCycle.name]: e2eReposCycle } }) },
    stdout: { write: (t: string) => out.push(t) },
    stderr: { write: (t: string) => err.push(t) },
    env: { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url },
    cwd,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

describe("reconcile --plan-json", () => {
  it("writes a part that reads back and composes, and the token appears in neither it nor the output", async () => {
    const cwd = memberDir("governance");
    // The mock holds the repository with another default branch, so the plan has one update.
    await mock.control.reset();
    const r = await reconcile(["--plan-json", "plan.json"], cwd);
    expect(r.code).toBe(0);
    const text = readFileSync(join(cwd, "plan.json"), "utf-8");
    const part = readChangeSetPartFile(JSON.parse(text), "warden", "governance", "azure-devops");
    expect(part.member).toMatchObject({ member: "governance", lexicon: "azure-devops", planner: "warden" });
    for (const e of part.entries) expect(e.address).toMatch(/^repo\/acme\/Platform\/api(#|$)/);
    expect(composeChangeSet([part]).entries.length).toBe(part.entries.length);
    expect(text + r.stdout + r.stderr).not.toContain(mock.tokens.bearer);
    // A dry run: no write reached the mock.
    expect((await mock.control.log()).filter((l: { method: string }) => l.method !== "GET")).toEqual([]);
  });

  it("with a token the mock refuses, stderr and the part's file hold no token", async () => {
    const cwd = memberDir("governance");
    const out: string[] = [];
    const err: string[] = [];
    const bad = "bad-token-value-123";
    const code = await runCli(["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--plan-json", "plan.json"], {
      version: "0.0.0",
      commands: { reconcile: reconcileCommand({ cycles: { [e2eReposCycle.name]: e2eReposCycle } }) },
      stdout: { write: (t: string) => out.push(t) },
      stderr: { write: (t: string) => err.push(t) },
      env: { PATH: process.env.PATH ?? "", AZDO_TOKEN: bad, [API_URL_ENV]: mock.url },
      cwd,
    });
    expect(code).toBe(3);
    const file = existsSync(join(cwd, "plan.json")) ? readFileSync(join(cwd, "plan.json"), "utf-8") : "";
    expect(file + out.join("") + err.join("")).not.toContain(bad);
    if (file) expect(JSON.parse(file).member.status).toBe("failed");
  });
});
