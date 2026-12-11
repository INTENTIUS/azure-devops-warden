/** `reconcile --plan-json` and `--member` through the command, with the fake cycles and client. */

import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChangeSetPartFile } from "@intentius/chant/change-set";
import { runCli } from "./run.js";
import { parseReconcileArgs, reconcileCommand, ReconcileArgError } from "./reconcile.js";
import { fakeClient, fakeGroupsCycle } from "../cycles/_testutil.js";

const TOKEN = "s3cr3t-token-value";
const POLICY = `
orgs:
  acme:
    owned: [variable-group]
    projects:
      Platform:
        variableGroups:
          build: {}
`;
const ROUTES = { "GET Platform/_apis/distributedtask/variablegroups": [{ id: 7, name: "old" }] };
const CONNECT = ["--org", "acme", "--token-env", "AZDO_TOKEN"];

/** A scratch workspace: `<root>/members/<member>/governance.yml`. */
function member(name: string): string {
  const dir = join(mkdtempSync(join(tmpdir(), "adw-plan-")), "members", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "governance.yml"), POLICY);
  return dir;
}

async function reconcile(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["reconcile", ...CONNECT, ...argv], {
    version: "0.0.0",
    commands: { reconcile: reconcileCommand({ cycles: { [fakeGroupsCycle.name]: fakeGroupsCycle }, client: () => fakeClient(ROUTES) }) },
    stdout: { write: (t: string) => out.push(t) },
    stderr: { write: (t: string) => err.push(t) },
    env: { AZDO_TOKEN: TOKEN },
    cwd,
  });
  return { code, stdout: out.join(""), stderr: err.join("") };
}

describe("--plan-json", () => {
  it("parses the flags", () => {
    expect(parseReconcileArgs([]).planJson).toBeUndefined();
    const a = parseReconcileArgs(["--plan-json", "p.json", "--member", "gov"]);
    expect(a.planJson).toBe("p.json");
    expect(a.member).toBe("gov");
  });

  it("refuses --mode apply, --member alone and a blank --member", () => {
    expect(() => parseReconcileArgs(["--mode", "apply", "--plan-json", "p.json"])).toThrow(/cannot be combined with --mode apply/);
    expect(() => parseReconcileArgs(["--member", "gov"])).toThrow(/give it with --plan-json/);
    expect(() => parseReconcileArgs(["--plan-json", "p.json", "--member", "  "])).toThrow(ReconcileArgError);
    expect(() => parseReconcileArgs(["--plan-json", "p.json", "--member"])).toThrow(/needs a value/);
  });

  it("writes a part naming the policy directory as the member, prints the plan as before, and keeps the token out", async () => {
    const cwd = member("governance");
    const r = await reconcile(["--plan-json", "plan.json"], cwd);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("1 to create");
    const text = readFileSync(join(cwd, "plan.json"), "utf-8");
    expect(text).not.toContain(TOKEN);
    const part = readChangeSetPartFile(JSON.parse(text), "warden", "governance", "azure-devops");
    expect(part.member).toMatchObject({ member: "governance", lexicon: "azure-devops", planner: "warden", status: "planned" });
    expect(part.entries.map((e) => [e.action, e.address])).toEqual(
      expect.arrayContaining([
        ["create", "project/acme/Platform#variable-group[build]"],
        ["delete", "project/acme/Platform#variable-group[old]"],
      ]),
    );
  });

  it("--member names the member in the part", async () => {
    const cwd = member("governance");
    expect((await reconcile(["--plan-json", "plan.json", "--member", "platform"], cwd)).code).toBe(0);
    const part = JSON.parse(readFileSync(join(cwd, "plan.json"), "utf-8"));
    expect(part.member.member).toBe("platform");
    expect(part.entries.every((e: { member: string }) => e.member === "platform")).toBe(true);
  });

  it("exits 2 with the siblings' message for --mode apply, and writes nothing", async () => {
    const cwd = member("governance");
    const r = await reconcile(["--mode", "apply", "--plan-json", "plan.json"], cwd);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--plan-json writes a plan without applying it; it cannot be combined with --mode apply");
    expect(existsSync(join(cwd, "plan.json"))).toBe(false);
  });

  it("exits 2 for a blank --member and for --member without --plan-json", async () => {
    const cwd = member("governance");
    expect((await reconcile(["--plan-json", "plan.json", "--member", " "], cwd)).code).toBe(2);
    expect((await reconcile(["--member", "gov"], cwd)).code).toBe(2);
  });
});
