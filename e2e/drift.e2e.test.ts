/**
 * `chant workspace drift` over the packed warden (INTENTIUS/chant#5609): the
 * built package is packed, unpacked as an installed package in a scratch
 * workspace, and the pinned chant's CLI reads a forge-governance member
 * against the mock. Needs `npm run build` first (just e2e builds).
 */
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { API_URL_ENV } from "../src/auth/options.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHANT = join(ROOT, "node_modules", ".bin", "chant");
const PACKAGE = "@intentius/azure-devops-warden";

const POLICY_YML = `orgs:
  acme:
    projects:
      Platform:
        description: Platform team
        repos:
          web:
            defaultBranch: trunk
`;
const POLICY_TS = `export default { orgs: { acme: { projects: { Platform: { description: "Platform team" } } } } };\n`;

const scratch = mkdtempSync(join(tmpdir(), "adw-drift-e2e-"));
let unpacked = "";
let mock: RunningMock;

beforeAll(async () => {
  expect(existsSync(join(ROOT, "dist", "drift-reader.mjs")), "dist/drift-reader.mjs is missing; run npm run build").toBe(true);
  const tarDir = join(scratch, "tarball");
  mkdirSync(tarDir);
  const packed = execFileSync("npm", ["pack", "--silent", "--pack-destination", tarDir], { cwd: ROOT, encoding: "utf-8" }).trim().split("\n").pop()!;
  unpacked = join(scratch, "unpacked");
  mkdirSync(unpacked);
  execFileSync("tar", ["xzf", join(tarDir, packed), "-C", unpacked, "--strip-components=1"]);
  mock = await startMock();
});
afterAll(async () => {
  await mock?.close();
});
beforeEach(async () => {
  await mock.control.reset();
});

let count = 0;
function workspace(policyFile: string, policy: string): string {
  const dir = join(scratch, `ws${++count}`);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const scope = join(dir, "node_modules", "@intentius");
  mkdirSync(scope, { recursive: true });
  cpSync(unpacked, join(scope, "azure-devops-warden"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules", "@intentius", "tsad-reference"), join(scope, "tsad-reference"));
  writeFileSync(join(dir, "chant.workspace.json"), JSON.stringify({ name: "ws", schema: 1, pins: [{ package: PACKAGE, version: "0.0.0" }], members: [{ name: "ado", dir: "gov/ado", kind: "forge-governance" }] }));
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  mkdirSync(dirname(join(dir, "gov/ado", policyFile)), { recursive: true });
  writeFileSync(join(dir, "gov/ado", policyFile), policy);
  return dir;
}

/** Asynchronous, because the mock answers from this process. */
async function drift(cwd: string, env: Record<string, string>) {
  const args = ["workspace", "drift", "--member", "ado", "--format", "json"];
  const opts = { cwd, encoding: "utf-8" as const, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", [API_URL_ENV]: mock.url, ...env } };
  try {
    const { stdout, stderr } = await run(CHANT, args, opts);
    return { out: `${stdout}${stderr}` };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

const writesLogged = async () => ((await mock.control.log()) as Array<{ method: string }>).filter((e) => e.method !== "GET");

describe("chant workspace drift with the packed warden", () => {
  test("the tarball holds the drift reader", () => {
    expect(existsSync(join(unpacked, "dist", "drift-reader.mjs"))).toBe(true);
  });

  test("reports the member's nodes from the mock, and writes nothing", async () => {
    const r = await drift(workspace("governance.yml", POLICY_YML), { AZDO_TOKEN: mock.tokens.bearer, AZDO_ORG: "acme" });
    expect(r.out).toContain("ado/project/acme/Platform");
    expect(r.out).toContain("ado/repo/acme/Platform/web");
    expect(r.out).toMatch(/drifted/);
    expect(await writesLogged()).toEqual([]);
  });

  test("reads a .ts policy", async () => {
    const r = await drift(workspace("governance.ts", POLICY_TS), { AZDO_TOKEN: mock.tokens.bearer, AZDO_ORG: "acme" });
    expect(r.out).toContain("ado/project/acme/Platform");
    expect(r.out).toMatch(/drifted/);
  });

  test("a missing token is reported as no-drift-read", async () => {
    const r = await drift(workspace("governance.yml", POLICY_YML), { AZDO_ORG: "acme" });
    expect(r.out).toContain("no-drift-read");
  });
});
