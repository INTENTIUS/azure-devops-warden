/**
 * The pipelines cycle, through the built CLI against the mock: read, apply,
 * converge, drift and delete, a rename, classic pipelines, and the run order
 * that lets a policy name a pipeline the same apply creates.
 * Part of the hermetic suite; `just e2e` builds first.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { MOCK_API_VERSIONS } from "./mock-azure-devops/api-versions.mjs";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const SCOPE = "project:acme/Platform";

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

function dirWith(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-pipelines-"));
  writeFileSync(join(dir, "governance.yml"), yaml);
  return dir;
}

async function cli(cwd: string, extra: string[], cycles = "pipelines") {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  const args = [CLI, "reconcile", "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", "--cycles", cycles, ...extra];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd });
    return { code: 0, stdout, stderr, all: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "", all: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

interface Def {
  id: number;
  name: string;
  path: string;
  revision: number;
  process?: { type: number; yamlFilename?: string };
  repository?: { name: string; defaultBranch?: string };
}

async function api<T>(path: string, query: Record<string, string> = {}): Promise<T> {
  const url = new URL(`${mock.url}/acme/${path}`);
  for (const [k, v] of Object.entries({ ...query, "api-version": MOCK_API_VERSIONS.buildDefinitions })) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${mock.tokens.bearer}` } });
  if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
  return (await res.json()) as T;
}
const defs = async () => (await api<{ value: Def[] }>("Platform/_apis/build/definitions", { includeAllProperties: "true" })).value;
const def = async (name: string) => (await defs()).find((d) => d.name === name);
const writes = async () => ((await mock.control.log()) as Array<{ method: string; path: string }>).filter((e) => e.method !== "GET");

const policy = (pipelines: string, owned = "") => `
orgs:
  acme:
${owned}    projects:
      Platform:
        pipelines:
${pipelines}`;

const WEB_CI = `          web-ci:
            folder: \\ci
            repository: web
            branch: trunk
            yamlPath: /azure-pipelines.yml
`;

describe("pipelines against the mock", () => {
  it("dry run plans the create and writes nothing; apply creates a YAML definition; a second dry run is empty", async () => {
    const cwd = dirWith(policy(WEB_CI));
    await mock.control.clearLog();
    const dry = await cli(cwd, []);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain(`${SCOPE} pipelines: create pipeline web-ci`);
    expect(await writes()).toEqual([]);
    expect(await defs()).toEqual([]);

    const applied = await cli(cwd, ["--mode", "apply"]);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("pipelines: applied 1, failed 0");
    expect(await def("web-ci")).toMatchObject({
      path: "\\ci",
      process: { type: 2, yamlFilename: "/azure-pipelines.yml" },
      repository: { name: "web", defaultBranch: "refs/heads/trunk" },
    });

    const again = await cli(cwd, []);
    expect(again.code, again.all).toBe(0);
    expect(again.stdout).toContain(`${SCOPE} pipelines: no changes`);
  });

  it("an out-of-band change shows as drift and the next apply corrects it with one PUT", async () => {
    const cwd = dirWith(policy(WEB_CI));
    expect((await cli(cwd, ["--mode", "apply"])).code).toBe(0);
    const id = (await def("web-ci"))!.id;
    await mock.control.change({ area: "buildDefinitions", org: "acme", project: "Platform", pipeline: "web-ci", set: { path: "\\moved", yamlFilename: "/other.yml", defaultBranch: "refs/heads/main" } });

    const dry = await cli(cwd, []);
    expect(dry.stdout).toContain('update pipeline web-ci folder: "\\\\moved" -> "\\\\ci"');
    expect(dry.stdout).toContain('branch: "refs/heads/main" -> "refs/heads/trunk"');
    expect(dry.stdout).toContain('yamlPath: "/other.yml" -> "/azure-pipelines.yml"');

    await mock.control.clearLog();
    expect((await cli(cwd, ["--mode", "apply"])).code).toBe(0);
    expect((await writes()).map((w) => `${w.method} ${w.path}`)).toEqual([`PUT /acme/Platform/_apis/build/definitions/${id}`]);
    expect(await def("web-ci")).toMatchObject({ id, path: "\\ci", process: { yamlFilename: "/azure-pipelines.yml" }, repository: { defaultBranch: "refs/heads/trunk" } });
    expect((await cli(cwd, [])).stdout).toContain("pipelines: no changes");
  });

  it("deletes an undeclared YAML pipeline only when owned lists pipeline, and never a classic one", async () => {
    await mock.control.change({ area: "buildDefinitions", org: "acme", project: "Platform", create: { name: "stray", repo: "api" } });
    await mock.control.change({ area: "buildDefinitions", org: "acme", project: "Platform", create: { name: "old-build", classic: true } });
    expect((await cli(dirWith(policy(WEB_CI)), ["--mode", "apply"])).code).toBe(0);
    expect((await defs()).map((d) => d.name).sort()).toEqual(["old-build", "stray", "web-ci"]);

    const owned = dirWith(policy(WEB_CI, "    owned: [pipeline]\n"));
    const dry = await cli(owned, []);
    expect(dry.stdout).toContain(`${SCOPE} pipelines: delete pipeline stray`);
    expect(dry.stdout).not.toContain("delete pipeline old-build");
    expect(dry.all).toContain("classic pipeline old-build is not a YAML pipeline and not removed");

    const gone = await cli(owned, ["--mode", "apply", "--removal-cap-fraction", "1"]);
    expect(gone.code, gone.all).toBe(0);
    expect((await defs()).map((d) => d.name).sort()).toEqual(["old-build", "web-ci"]);
    expect((await cli(owned, [])).stdout).toContain("pipelines: no changes");
  });

  it("a classic pipeline the policy names is an error, and it is never written", async () => {
    await mock.control.change({ area: "buildDefinitions", org: "acme", project: "Platform", create: { name: "old-build", classic: true } });
    await mock.control.clearLog();
    const r = await cli(dirWith(policy("          old-build:\n            yamlPath: /azure-pipelines.yml\n")), ["--mode", "apply"]);
    expect(r.code).toBe(2);
    expect(r.all).toContain("old-build is a classic pipeline; the warden writes only YAML pipelines");
    expect(await writes()).toEqual([]);
    expect((await def("old-build"))!.process).toEqual({ type: 1 });
  });

  it("previously renames a pipeline as one update that keeps its id, so a build validation policy on it stays put", async () => {
    const base = `
orgs:
  acme:
    projects:
      Platform:
        pipelines:
          NAME:
            PREVrepository: api
            yamlPath: /azure-pipelines.yml
        repos:
          api:
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: NAME, displayName: CI }
`;
    const first = dirWith(base.replaceAll("NAME", "api-ci").replace("PREV", ""));
    const made = await cli(first, ["--mode", "apply"], "pipelines,branch-policies");
    expect(made.code, made.all).toBe(0);
    const id = (await def("api-ci"))!.id;

    const renamed = dirWith(base.replaceAll("NAME", "api-build").replace("PREV", "previously: api-ci\n            "));
    const dry = await cli(renamed, [], "pipelines,branch-policies");
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain('update pipeline api-build name: "api-ci" -> "api-build"');
    expect(dry.stdout).toContain(`${SCOPE} branch-policies: no changes`);

    await mock.control.clearLog();
    const applied = await cli(renamed, ["--mode", "apply"], "pipelines,branch-policies");
    expect(applied.code, applied.all).toBe(0);
    expect((await writes()).map((w) => `${w.method} ${w.path}`)).toEqual([`PUT /acme/Platform/_apis/build/definitions/${id}`]);
    expect((await defs()).map((d) => [d.id, d.name])).toEqual([[id, "api-build"]]);
    const settled = await cli(renamed, [], "pipelines,branch-policies");
    expect(settled.stdout).toContain(`${SCOPE} pipelines: no changes`);
    expect(settled.stdout).toContain(`${SCOPE} branch-policies: no changes`);
  });

  it("runs before branch-policies and pipeline-permissions: a policy naming a new pipeline converges in one apply", async () => {
    const cwd = dirWith(`
orgs:
  acme:
    projects:
      Platform:
        pipelines:
          api-ci: { repository: api, yamlPath: /azure-pipelines.yml }
        repos:
          api:
            pipelines: [api-ci]
            branchPolicies:
              - { type: build-validation, refName: main, pipeline: api-ci, displayName: CI }
`);
    const all = "pipelines,branch-policies,pipeline-permissions";
    const dry = await cli(cwd, [], all);
    expect(dry.code, dry.all).toBe(0);
    expect(dry.stdout).toContain("create pipeline api-ci");
    expect(dry.all).toContain("pipeline 'api-ci' does not exist yet; the pipelines cycle creates it first in an apply");

    const applied = await cli(cwd, ["--mode", "apply"], all);
    expect(applied.code, applied.all).toBe(0);
    expect(applied.stdout).toContain("pipelines: applied 1, failed 0");
    expect(applied.stdout).toContain("branch-policies: applied 1, failed 0");
    expect(applied.stdout).toContain("pipeline-permissions: applied 1, failed 0");

    const again = await cli(cwd, [], all);
    expect(again.code, again.all).toBe(0);
    for (const c of all.split(",")) expect(again.stdout).toContain(`${SCOPE} ${c}: no changes`);
  });
});
