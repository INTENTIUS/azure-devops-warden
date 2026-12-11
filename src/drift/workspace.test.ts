/**
 * `chant workspace drift --member` over this package's kind: a throwaway chant
 * workspace pins the package (its kinds file and schema, and the drift reader
 * bundled the way `build:drift` bundles it), and chant's own
 * `readWorkspaceDrift` imports the reader and reads a forge-governance
 * member. The organization is the stateful mock; nothing leaves the machine.
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { driftReadDocument, readWorkspaceDrift } from "@intentius/chant/workspace/drift-cli";
import { API_URL_ENV } from "../auth/options.js";
import { startMock, type RunningMock } from "../../e2e/mock-azure-devops/server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));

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

/** A chant workspace with one forge-governance member, `ado` in `org/`, and this package installed. */
async function workspace(policy: string): Promise<string> {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "adw-drift-ws-")));
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(ws, rel)), { recursive: true });
    writeFileSync(join(ws, rel), text);
  };
  write(
    "chant.workspace.json",
    JSON.stringify({ name: "acme", schema: 1, pins: [{ package: pkg.name, version: pkg.version }], members: [{ name: "ado", dir: "org", kind: "forge-governance" }] }, null, 2),
  );
  write("org/governance.yml", policy);
  write(".gitignore", "node_modules\n");
  const installed = join(ws, "node_modules", ...pkg.name.split("/"));
  write(join("node_modules", ...pkg.name.split("/"), "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, type: "module", exports: pkg.exports }));
  cpSync(join(root, "workspace-kinds.json"), join(installed, "workspace-kinds.json"));
  cpSync(join(root, "schemas"), join(installed, "schemas"), { recursive: true });
  const common = { bundle: true, platform: "node", format: "esm", banner: { js: "import{createRequire as __cr}from'module';const require=__cr(import.meta.url);" }, logLevel: "silent" } as const;
  await build({ ...common, entryPoints: [join(root, "src/graph/entry.ts")], outfile: join(installed, "dist/graph-reader.mjs") });
  await build({ ...common, entryPoints: [join(root, "src/drift/entry.ts")], external: ["@intentius/tsad-reference"], outfile: join(installed, "dist/drift-reader.mjs") });
  execFileSync("git", ["init", "-q"], { cwd: ws });
  return ws;
}

const POLICY = `orgs:
  acme:
    projects:
      Platform:
        description: Platform team
        repos:
          web:
            defaultBranch: trunk
`;

const read = async (ws: string) => {
  const answer = await readWorkspaceDrift({ cwd: ws, member: "ado" });
  if ("error" in answer) throw new Error(`${answer.error.code}: ${answer.error.message}`);
  return driftReadDocument("ado", answer);
};

function connect(env: Record<string, string>) {
  vi.stubEnv(API_URL_ENV, mock.url);
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
}

describe("chant workspace drift over the forge-governance kind", () => {
  test("reports the member: drift where the organization differs, in-sync where it matches", async () => {
    connect({ AZDO_TOKEN: mock.tokens.bearer, AZDO_ORG: "acme" });
    try {
      const ws = await workspace(POLICY);
      const drifted = await read(ws);
      expect(drifted.records.map((r) => [r.member, r.engine, r.address, r.status, r.node])).toEqual([
        ["ado", "warden", "org/acme", "in-sync", "ado/org/acme"],
        ["ado", "warden", "project/acme/Platform", "drifted", "ado/project/acme/Platform"],
        ["ado", "warden", "repo/acme/Platform/web", "in-sync", "ado/repo/acme/Platform/web"],
      ]);
      expect(((await mock.control.log()) as Array<{ method: string }>).filter((e) => e.method !== "GET")).toEqual([]);

      const clean = await read(await workspace(POLICY.replace("Platform team", "Platform services")));
      expect(clean.records.map((r) => [r.address, r.status])).toEqual([
        ["org/acme", "in-sync"],
        ["project/acme/Platform", "in-sync"],
        ["repo/acme/Platform/web", "in-sync"],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  test("answers no-drift-read when the token variable is unset", async () => {
    connect({ AZDO_TOKEN: "", AZDO_ORG: "acme" });
    try {
      const answer = await readWorkspaceDrift({ cwd: await workspace(POLICY), member: "ado" });
      expect("error" in answer && answer.error.code).toBe("no-drift-read");
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
});
