/**
 * `reconcile` against the mock. Part of the hermetic suite; `just e2e` builds
 * first.
 *
 * Two ways in:
 *
 * - The built CLI (dist/cli.js), run as a pipeline runs it, for everything
 *   the registered cycles decide. No cycle is registered yet, so these runs
 *   send nothing.
 * - The same command in-process (`runCli` with `reconcileCommand({ cycles })`),
 *   with the test-only cycle in `test-cycle.ts`, for the runs that need a
 *   cycle to send requests. The client is the real one, pointed at the mock
 *   through AZURE_DEVOPS_WARDEN_API_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { reconcileCommand } from "../src/cli/reconcile.js";
import { runCli } from "../src/cli/run.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";
import { e2eReposCycle } from "./test-cycle.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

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

/** A working directory holding `governance.yml`. */
function policyDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-e2e-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

/** Only the variables a pipeline would set: the bearer token and the mock's URL. No PAT variable. */
const pipelineEnv = () => ({ PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url });

/** Run the built CLI. */
async function cli(args: string[], cwd?: string) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env: pipelineEnv(), cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** Run `reconcile` in-process with the test-only cycle. */
async function reconcile(args: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["reconcile", ...args], {
    version: "0.0.0",
    commands: { reconcile: reconcileCommand({ cycles: { [e2eReposCycle.name]: e2eReposCycle } }) },
    stdout: { write: (t: string) => out.push(t) },
    stderr: { write: (t: string) => err.push(t) },
    env: pipelineEnv(),
    cwd,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

const SETUP_COMMAND = ["reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer"];

const POLICY = `
orgs:
  acme:
    projects:
      Platform:
        repos:
          api:
            defaultBranch: main
          web:
            defaultBranch: main
`;

describe("the built CLI", () => {
  it("starts, prints its version and help, and sends nothing to the API", async () => {
    const version = await cli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: azure-devops-warden");
    expect(help.stdout).toContain("reconcile");
    expect(await mock.control.log()).toEqual([]);
    expect(version.stdout + version.stderr + help.stdout + help.stderr).not.toContain(mock.tokens.bearer);
  });

  it("runs the command line SETUP.md shows, reading governance.yml from the working directory", async () => {
    const r = await cli(SETUP_COMMAND, policyDir(POLICY));
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("dry run (nothing is written) for organization acme");
    // The policy declares projects and repos, so the projects and repos cycles read, and only read.
    const log = (await mock.control.log()) as Array<{ method: string }>;
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((e) => e.method === "GET")).toBe(true);
  });

  it("reconcile without --org or --token-env exits 2 naming the flag, and sends nothing", async () => {
    const cwd = policyDir(POLICY);
    const noOrg = await cli(["reconcile", "--token-env", "AZDO_TOKEN"], cwd);
    expect(noOrg.code).toBe(2);
    expect(noOrg.stderr).toMatch(/missing --org/);
    const noToken = await cli(["reconcile", "--org", "acme"], cwd);
    expect(noToken.code).toBe(2);
    expect(noToken.stderr).toMatch(/missing --token-env/);
    expect(await mock.control.log()).toEqual([]);
  });

  it("reconcile against an Azure DevOps Server URL exits 2 saying Services only", async () => {
    const r = await cli(["reconcile", "--org", "https://tfs.example.com/tfs/DefaultCollection", "--token-env", "AZDO_TOKEN"], policyDir(POLICY));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/Azure DevOps Services only/);
    expect(await mock.control.log()).toEqual([]);
  });

  it("reconcile with an unknown cycle exits 2 and lists the known ones", async () => {
    const r = await cli([...SETUP_COMMAND, "--cycles", "nope"], policyDir(POLICY));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown cycle: nope. Known cycles:");
  });
});

describe("reconcile with a cycle, against the mock", () => {
  it("runs with --auth bearer and no PAT variable set, and the mock log shows bearer auth", async () => {
    const r = await reconcile(SETUP_COMMAND.slice(1), policyDir(POLICY));
    expect(r.code).toBe(0);
    const log = await mock.control.log();
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((e) => e.auth === "bearer" && e.status === 200)).toBe(true);
  });

  it("a cycle whose section no scope declares sends no request", async () => {
    const r = await reconcile(SETUP_COMMAND.slice(1), policyDir("orgs:\n  acme:\n    projects:\n      Platform: {}\n"));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("e2e-repos: no scope declares its section, so it sent nothing");
    expect(await mock.control.log()).toEqual([]);
  });

  it("after a 401 from the mock exits 3 with one error naming the organization, and no token in the output", async () => {
    await mock.control.next({ status: 401, count: 5 });
    const policy = POLICY + "      Data:\n        repos:\n          pipelines: {}\n";
    const r = await reconcile(SETUP_COMMAND.slice(1), policyDir(policy));
    expect(r.code).toBe(3);
    const errors = r.stderr.trim().split("\n");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("organization 'acme'");
    expect(errors[0]).toContain("e2e-repos in project:acme/Platform, e2e-repos in project:acme/Data");
    // The client stops after the first 401, so the second scope sends nothing.
    expect(await mock.control.log()).toHaveLength(1);
    expect(r.stdout + r.stderr).not.toContain(mock.tokens.bearer);
  });

  it("--request-budget 1 stops with a message naming --request-budget", async () => {
    const policy = POLICY + "      Data:\n        repos:\n          pipelines: {}\n";
    const r = await reconcile([...SETUP_COMMAND.slice(1), "--request-budget", "1"], policyDir(policy));
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("raise it with --request-budget <n>");
    expect(r.stderr).toContain("not reached: e2e-repos@project:acme/Data");
    expect(await mock.control.log()).toHaveLength(1);
  });

  // `--plan-json` is INTENTIUS/chant#5610. The token is already kept out of
  // stdout and stderr; the tests above check both after a 401.

  it("drift: apply, change on the mock, dry run shows drift and sends no write, apply, dry run is empty", async () => {
    const cwd = policyDir(POLICY);
    const repoBranch = async (name: string) => {
      const res = await fetch(`${mock.url}/acme/Platform/_apis/git/repositories/${name}?api-version=7.1`, { headers: { Authorization: `Bearer ${mock.tokens.bearer}` } });
      return ((await res.json()) as { defaultBranch?: string }).defaultBranch;
    };

    // The seed has web on trunk; the first apply moves it to main.
    const first = await reconcile([...SETUP_COMMAND.slice(1), "--mode", "apply"], cwd);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('project:acme/Platform e2e-repos: update repo web defaultBranch: "refs/heads/trunk" -> "refs/heads/main"');
    expect(await repoBranch("web")).toBe("refs/heads/main");

    // Someone changes it behind the warden's back.
    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "web", set: { defaultBranch: "refs/heads/dev" } });
    await mock.control.clearLog();
    const dry = await reconcile(SETUP_COMMAND.slice(1), cwd);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('project:acme/Platform e2e-repos: update repo web defaultBranch: "refs/heads/dev" -> "refs/heads/main"');
    const dryLog = await mock.control.log();
    expect(dryLog.length).toBeGreaterThan(0);
    expect(dryLog.filter((e) => e.method !== "GET")).toEqual([]);
    expect(await repoBranch("web")).toBe("refs/heads/dev");

    const fix = await reconcile([...SETUP_COMMAND.slice(1), "--mode", "apply"], cwd);
    expect(fix.code).toBe(0);
    expect(fix.stdout).toContain("project:acme/Platform e2e-repos: applied 1, failed 0");

    const after = await reconcile(SETUP_COMMAND.slice(1), cwd);
    expect(after.code).toBe(0);
    expect(after.stdout).toContain("project:acme/Platform e2e-repos: no changes");
  });
});
