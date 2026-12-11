/**
 * `repos` against the mock, through the built CLI (dist/cli.js), and the
 * list it writes against a chant binary.
 *
 * The last block runs `chant workspace check --forge-repos` with the binary
 * named by CHANT_BIN, which must be a chant that reads Azure DevOps
 * repository URLs (the key `dev.azure.com/{org}/{project}/_git/{repo}`). It
 * skips when the variable is unset, because the chant this repository pins
 * compares Azure DevOps URLs as written and cannot match an SSH member.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { clientFromConnection } from "../src/auth/client.js";
import { API_URL_ENV } from "../src/auth/options.js";
import { reposCommand } from "../src/cli/repos.js";
import { runCli } from "../src/cli/run.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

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

const env = () => ({ PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url });

async function cli(args: string[], cwd?: string) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, "repos", ...args], { env: env(), cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const URL_BASE = "https://dev.azure.com/acme";

describe("repos through the built CLI", () => {
  it("lists every project's repositories, sends only GET, and a disabled repo is archived", async () => {
    await mock.control.change({ area: "repositories", org: "acme", project: "Platform", repo: "web", set: { isDisabled: true } });
    await mock.control.clearLog();
    const r = await cli(["--org", "acme", "--token-env", "AZDO_TOKEN"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      forge: "azure-devops",
      org: "acme",
      repos: [
        { url: `${URL_BASE}/Data/_git/pipelines` },
        { url: `${URL_BASE}/Platform/_git/api` },
        { url: `${URL_BASE}/Platform/_git/web`, archived: true },
      ],
    });
    const log = (await mock.control.log()) as { method: string; path: string }[];
    expect(log.every((e) => e.method === "GET")).toBe(true);
    expect(log.map((e) => e.path)).toEqual(["/acme/_apis/projects", "/acme/Platform/_apis/git/repositories", "/acme/Data/_apis/git/repositories"]);
  });

  it("--project lists only the named project", async () => {
    const r = await cli(["--org", "acme", "--token-env", "AZDO_TOKEN", "--project", "data"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).repos).toEqual([{ url: `${URL_BASE}/Data/_git/pipelines` }]);
  });

  it("an unknown --project exits 2, names it, and writes no file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adw-repos-e2e-"));
    const r = await cli(["--org", "acme", "--token-env", "AZDO_TOKEN", "--project", "Ghost", "--out", "repos.json"], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown project: Ghost");
    expect(existsSync(join(dir, "repos.json"))).toBe(false);
  });

  it("a refused identity exits 3", async () => {
    const r = await run(process.execPath, [CLI, "repos", "--org", "acme", "--token-env", "BAD"], { env: { ...env(), BAD: "wrong" } }).then(
      () => ({ code: 0 }),
      (e: { code?: number }) => ({ code: e.code }),
    );
    expect(r.code).toBe(3);
  });
});

describe("repos pages through projects", () => {
  it("lists every repository when the project list takes several pages", async () => {
    await mock.control.seed({
      orgs: { acme: { projects: { P1: { repos: { a: {} } }, P2: { repos: { b: {} } }, P3: { repos: { c: {} } } } } },
    });
    await mock.control.clearLog();
    const out: string[] = [];
    const cmd = reposCommand({ client: (c) => clientFromConnection(c, { pageSize: 2 }) });
    const code = await runCli(["repos", "--org", "acme", "--token-env", "AZDO_TOKEN"], {
      version: "1",
      commands: { repos: cmd },
      stdout: { write: (t) => out.push(t) },
      stderr: { write: () => {} },
      env: env(),
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join("")).repos.map((r: { url: string }) => r.url.split("/").slice(-3).join("/"))).toEqual([
      "Data/_git/pipelines",
      "P1/_git/a",
      "P2/_git/b",
      "P3/_git/c",
      "Platform/_git/api",
      "Platform/_git/web",
    ]);
    const projectCalls = ((await mock.control.log()) as { path: string }[]).filter((e) => e.path === "/acme/_apis/projects");
    expect(projectCalls.length).toBeGreaterThan(1);
  });
});

const CHANT_BIN = process.env.CHANT_BIN;

describe.skipIf(!CHANT_BIN)(`chant workspace check --forge-repos on the written list${CHANT_BIN ? "" : " (skipped: CHANT_BIN is unset; set it to a chant that reads Azure DevOps URLs)"}`, () => {
  /** An org workspace: one HTTPS member, one SSH member, and whatever else `extra` adds. */
  function workspace(urls: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "adw-chant-"));
    const members = Object.entries(urls).map(([name, url]) => ({ name, kind: "repo", repo: { url, rev: SHA } }));
    writeFileSync(join(root, "chant.workspace.json"), JSON.stringify({ name: "acme", schema: 1, scope: "org", members }));
    return root;
  }

  async function check(root: string, list: string) {
    try {
      const { stdout, stderr } = await run(CHANT_BIN!, ["workspace", "check", "--forge-repos", list], { cwd: root, env: { ...process.env } });
      return { code: 0, text: stdout + stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? -1, text: (e.stdout ?? "") + (e.stderr ?? "") };
    }
  }

  async function writeList(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "adw-list-"));
    const r = await cli(["--org", "acme", "--token-env", "AZDO_TOKEN", "--out", join(dir, "repos.json")]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, "repos.json"), "utf8")).repos).toHaveLength(3);
    return join(dir, "repos.json");
  }

  const members = {
    api: `${URL_BASE}/Platform/_git/api`,
    web: "git@ssh.dev.azure.com:v3/acme/Platform/web",
    pipelines: "ssh://git@ssh.dev.azure.com/v3/acme/Data/pipelines",
  };

  it("passes with HTTPS and SSH members", async () => {
    const r = await check(workspace(members), await writeList());
    expect(r.text).not.toMatch(/WSP014|WSP015/);
    expect(r.code).toBe(0);
  });

  it("reports a repo the workspace lacks as WSP014 and a member the list lacks as WSP015", async () => {
    const { web: _web, ...rest } = members;
    const r = await check(workspace({ ...rest, gone: `${URL_BASE}/Platform/_git/gone` }), await writeList());
    expect(r.text).toMatch(/WSP014/);
    expect(r.text).toMatch(/WSP015/);
    expect(r.code).not.toBe(0);
  });
});
