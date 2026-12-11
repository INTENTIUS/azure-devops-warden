/**
 * The package as a workspace gets it (INTENTIUS/chant#5608): `npm pack` the
 * built package, unpack it as an installed package under a scratch workspace's
 * node_modules, and run chant's `workspace ls`, `check` and `graph` against it.
 * chant is the pinned devDependency, so the kind loads from the tarball with
 * the chant a consumer would have.
 *
 * Needs `npm run build` first (just e2e builds). The scratch workspaces and
 * the tarball live in a temp directory; nothing is written in the repository.
 *
 * One test needs a chant newer than the pin: two wardens pinned in one
 * workspace, each member naming its package with `kindPackage`. It runs
 * against the chant binary CHANT_BIN names and is skipped when that is unset.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PINNED_CHANT = join(ROOT, "node_modules", ".bin", "chant");
const PACKAGE = "@intentius/azure-devops-warden";
const POLICY_YML = `orgs:
  acme:
    projects:
      Platform:
        repos:
          api: { defaultBranch: main }
      Payments:
        repos:
          api: {}
`;
const POLICY_TS = `export default {
  orgs: {
    acme: {
      projects: {
        Platform: { repos: { api: { defaultBranch: "main" } } },
        Payments: { repos: { api: {} } },
      },
    },
  },
};
`;

const scratch = mkdtempSync(join(tmpdir(), "adow-workspace-"));
let unpacked = "";

beforeAll(() => {
  expect(existsSync(join(ROOT, "dist", "graph-reader.mjs")), "dist/graph-reader.mjs is missing; run npm run build").toBe(true);
  const tarDir = join(scratch, "tarball");
  mkdirSync(tarDir);
  const packed = execFileSync("npm", ["pack", "--silent", "--pack-destination", tarDir], { cwd: ROOT, encoding: "utf-8" }).trim().split("\n").pop()!;
  unpacked = join(scratch, "unpacked");
  mkdirSync(unpacked);
  execFileSync("tar", ["xzf", join(tarDir, packed), "-C", unpacked, "--strip-components=1"]);
});

/** A scratch workspace: a git repository whose node_modules holds the unpacked tarball (and its one runtime dependency). */
function workspace(name: string, members: unknown[], files: Record<string, string>, pins: unknown[] = [{ package: PACKAGE, version: "0.0.0" }]): string {
  const dir = join(scratch, name);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const scope = join(dir, "node_modules", "@intentius");
  mkdirSync(scope, { recursive: true });
  cpSync(unpacked, join(scope, "azure-devops-warden"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules", "@intentius", "tsad-reference"), join(scope, "tsad-reference"));
  writeFileSync(join(dir, "chant.workspace.json"), JSON.stringify({ name, schema: 1, pins, members }));
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function chant(bin: string, cwd: string, ...args: string[]): { status: number | null; out: string; stdout: string } {
  const r = spawnSync(bin, args, { cwd, encoding: "utf-8" });
  return { status: r.status, stdout: r.stdout, out: `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "") };
}

const ado = { name: "ado", dir: "gov/ado", kind: "forge-governance" };
const graphOf = (bin: string, cwd: string) => {
  const r = chant(bin, cwd, "workspace", "graph");
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout) as { members: { name: string; status: string; reason: unknown }[]; nodes: { id: string }[]; edges: { from: string; to: string }[] };
};

describe("the packed warden in a workspace, with the pinned chant", () => {
  test("the tarball holds the kinds file, the schema and the graph reader", () => {
    for (const f of ["workspace-kinds.json", "schemas/governance.schema.json", "dist/graph-reader.mjs", "package.json"]) {
      expect(existsSync(join(unpacked, f)), f).toBe(true);
    }
  });

  test("a member holding governance.yml is listed with kind forge-governance and the check passes", () => {
    const dir = workspace("yml", [ado], { "gov/ado/governance.yml": POLICY_YML });
    const ls = chant(PINNED_CHANT, dir, "workspace", "ls");
    expect(ls.status, ls.out).toBe(0);
    expect(ls.out).toMatch(/ado\s+forge-governance\s+gov\/ado/);
    const check = chant(PINNED_CHANT, dir, "workspace", "check");
    expect(check.status, check.out).toBe(0);
  });

  test("a misspelled policy field fails the check as WSP012 with the field's path", () => {
    const dir = workspace("typo", [ado], { "gov/ado/governance.yml": "orgs:\n  acme:\n    projcts: {}\n" });
    const check = chant(PINNED_CHANT, dir, "workspace", "check");
    expect(check.status).not.toBe(0);
    expect(check.out).toContain("WSP012");
    expect(check.out).toContain("projcts");
    expect(check.out).toContain("/orgs/acme");
  });

  test("workspace graph draws the policy with ids that carry the project, and no id repeats for two repos named api", () => {
    const dir = workspace("graph", [ado], { "gov/ado/governance.yml": POLICY_YML });
    const g = graphOf(PINNED_CHANT, dir);
    expect(g.members[0]).toMatchObject({ name: "ado", status: "composed" });
    const ids = g.nodes.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining(["ado/org/acme", "ado/project/acme/Platform", "ado/project/acme/Payments", "ado/repo/acme/Platform/api", "ado/repo/acme/Payments/api"]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(g.edges).toContainEqual(expect.objectContaining({ from: "ado/repo/acme/Platform/api", to: "ado/project/acme/Platform" }));
  });

  test("a member holding only governance.ts is probed, listed and drawn as the YAML member is", () => {
    const dir = workspace("ts", [ado], { "gov/ado/governance.ts": POLICY_TS });
    const ls = chant(PINNED_CHANT, dir, "workspace", "ls");
    expect(ls.out).toMatch(/ado\s+forge-governance\s+gov\/ado/);
    const ts = graphOf(PINNED_CHANT, dir);
    const yml = graphOf(PINNED_CHANT, workspace("ts-yml", [ado], { "gov/ado/governance.yml": POLICY_YML }));
    expect(ts.members[0].status).toBe("composed");
    expect(ts.nodes.map((n) => n.id)).toEqual(yml.nodes.map((n) => n.id));
    expect(ts.edges).toEqual(yml.edges);
  });

  test("a governance.ts the fold cannot evaluate gives a reader error naming the expression", () => {
    const bad = `export default { orgs: { acme: { projects: { Platform: { previously: process.env.OLD } } } } };\n`;
    const dir = workspace("not-data", [ado], { "gov/ado/governance.ts": bad });
    const r = chant(PINNED_CHANT, dir, "workspace", "graph");
    const g = JSON.parse(r.stdout) as { members: { status: string; reason: { message?: string } | null }[]; nodes: unknown[] };
    expect(g.nodes).toEqual([]);
    expect(g.members[0].status).not.toBe("composed");
    expect(JSON.stringify(g.members[0].reason)).toMatch(/ambient \\"process\\" read/);
  });

  test("a member link to the member's repos output is accepted by the check", () => {
    const docs = { name: "docs", dir: "docs", kind: "other", because: "prose", links: [{ member: "ado", output: "repos" }] };
    const dir = workspace("links", [ado, docs], { "gov/ado/governance.yml": POLICY_YML, "docs/README.md": "" });
    const check = chant(PINNED_CHANT, dir, "workspace", "check");
    expect(check.status, check.out).toBe(0);
  });
});

const CHANT_BIN = process.env.CHANT_BIN;

describe.skipIf(!CHANT_BIN)("beside another warden, with the chant CHANT_BIN names (set it to a chant that has kindPackage; skipped otherwise)", () => {
  const OTHER = "@acme/other-warden";
  test("each member's kindPackage picks its own warden's kind, and the check, ls and graph agree", () => {
    const dir = workspace(
      "two",
      [
        { ...ado, kindPackage: PACKAGE },
        { name: "other", dir: "gov/other", kind: "forge-governance", kindPackage: OTHER },
      ],
      { "gov/ado/governance.yml": POLICY_YML, "gov/other/governance.yml": "org: acme\n" },
      [
        { package: PACKAGE, version: "0.0.0" },
        { package: OTHER, version: "1.0.0" },
      ],
    );
    const at = join(dir, "node_modules", OTHER);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "package.json"), JSON.stringify({ name: OTHER, version: "1.0.0", exports: { "./workspace-kinds": "./workspace-kinds.json" } }));
    writeFileSync(join(at, "governance.schema.json"), JSON.stringify({ type: "object", required: ["org"], properties: { org: { type: "string" } } }));
    writeFileSync(
      join(at, "workspace-kinds.json"),
      JSON.stringify({
        schema: 1,
        kinds: [
          {
            name: "forge-governance",
            description: "another warden's policy",
            precedence: 200,
            probe: { anyFile: ["governance.yml"] },
            outputs: ["repos", "teams"],
            memberFile: { path: "governance.yml", schema: "governance.schema.json" },
          },
        ],
      }),
    );
    const ls = chant(CHANT_BIN!, dir, "workspace", "ls");
    expect(ls.status, ls.out).toBe(0);
    const check = chant(CHANT_BIN!, dir, "workspace", "check");
    expect(check.status, check.out).toBe(0);
    const g = graphOf(CHANT_BIN!, dir);
    expect(g.members.find((m) => m.name === "ado")).toMatchObject({ status: "composed" });
    expect(g.nodes.map((n) => n.id)).toContain("ado/repo/acme/Platform/api");
  });
});
