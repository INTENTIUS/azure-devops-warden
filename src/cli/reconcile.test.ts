import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./run.js";
import { parseReconcileArgs, reconcileCommand, ReconcileArgError, selectCycles } from "./reconcile.js";
import { COMMAND_REGISTRY } from "./registry.js";
import { AzureDevOpsApiError, AzureDevOpsAuthError } from "../auth/errors.js";
import { fakeClient, fakeGroupsCycle, fakePoolsCycle, fakeSettingsCycle, type FakeAnswer, type FakeClient } from "../cycles/_testutil.js";

const TOKEN = "s3cr3t-token-value";
const CYCLES = { [fakeSettingsCycle.name]: fakeSettingsCycle, [fakeGroupsCycle.name]: fakeGroupsCycle, [fakePoolsCycle.name]: fakePoolsCycle };
const SETTINGS = "GET Platform/_apis/build/generalsettings";
const GROUPS = "GET Platform/_apis/distributedtask/variablegroups";

const POLICY = `
orgs:
  acme:
    owned: [variable-group]
    projects:
      Platform:
        pipelineSettings:
          enforceJobAuthScope: true
        variableGroups:
          build: {}
`;

function dir(files: Record<string, string> = { "governance.yml": POLICY }): string {
  const d = mkdtempSync(join(tmpdir(), "adw-reconcile-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
}

/** Run `reconcile` in-process with the fake cycles and a fake client answering `routes`. */
async function reconcile(argv: string[], opts: { routes?: Record<string, FakeAnswer>; cwd?: string; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  let client: FakeClient | undefined;
  const command = reconcileCommand({
    cycles: CYCLES,
    client: () => (client = fakeClient(opts.routes ?? {})),
  });
  const code = await runCli(["reconcile", ...argv], {
    version: "0.0.0",
    commands: { reconcile: command },
    stdout: { write: (t: string) => out.push(t) },
    stderr: { write: (t: string) => err.push(t) },
    env: opts.env ?? { AZDO_TOKEN: TOKEN },
    cwd: opts.cwd ?? dir(),
  });
  const stdout = out.join("");
  const stderr = err.join("");
  expect(stdout + stderr).not.toContain(TOKEN);
  return { code, stdout, stderr, client };
}

const CONNECT = ["--org", "acme", "--token-env", "AZDO_TOKEN"];

describe("reconcile exit codes", () => {
  it("0 for a dry run that found drift, with the plan printed and nothing written", async () => {
    const r = await reconcile(CONNECT, { routes: { [SETTINGS]: { enforceJobAuthScope: false }, [GROUPS]: [{ id: 1, name: "build" }] } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("dry run (nothing is written) for organization acme");
    expect(r.stdout).toContain("project:acme/Platform fake-settings: update fake-settings Platform enforceJobAuthScope: false -> true");
    expect(r.client!.writes()).toEqual([]);
  });

  it("0 for an apply that wrote the plan", async () => {
    const r = await reconcile([...CONNECT, "--mode", "apply"], { routes: { [SETTINGS]: { enforceJobAuthScope: false }, [GROUPS]: [{ id: 1, name: "build" }] } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("project:acme/Platform fake-settings: applied 1, failed 0");
    expect(r.client!.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH Platform/_apis/build/generalsettings"]);
  });

  it("1 when the removal cap blocks an apply, naming --allow-guardrail-override; with the flag the plan applies", async () => {
    const routes = { [SETTINGS]: {}, [GROUPS]: [{ id: 1, name: "build" }, { id: 2, name: "x" }, { id: 3, name: "y" }] };
    const blocked = await reconcile([...CONNECT, "--mode", "apply", "--cycles", "fake-groups"], { routes });
    expect(blocked.code).toBe(1);
    expect(blocked.stdout).toMatch(/project:acme\/Platform fake-groups: blocked by a guardrail, nothing applied: .*--allow-guardrail-override applies it anyway/);
    expect(blocked.client!.writes()).toEqual([]);
    // The cap's message names the flag that sets it, not the option of the library underneath.
    expect(blocked.stdout).not.toContain("maxFraction");
    expect(blocked.stdout).toContain("raise --removal-cap-fraction to proceed");

    const forced = await reconcile([...CONNECT, "--mode", "apply", "--cycles", "fake-groups", "--allow-guardrail-override"], { routes });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("guardrail overridden by --allow-guardrail-override");
    expect(forced.client!.writes().map((c) => c.method)).toEqual(["DELETE", "DELETE"]);
  });

  it("0 for a dry run the cap would block, saying so", async () => {
    const r = await reconcile(CONNECT, { routes: { [SETTINGS]: {}, [GROUPS]: [{ id: 1, name: "build" }, { id: 2, name: "x" }, { id: 3, name: "y" }] } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("a guardrail would block this apply");
  });

  it("2 when a cycle leaves declared objects out for policy errors, and the summary line does not say no changes", async () => {
    const erring = { ...fakeSettingsCycle, diff: () => ({ entries: [], managedCounts: {}, errors: ["entry one: reviewer 'nobody' matches no user or group", "entry two: pipeline 'gone' was not resolved"] }) };
    const out: string[] = [];
    const command = reconcileCommand({ cycles: { [erring.name]: erring }, client: () => fakeClient({ [SETTINGS]: {} }) });
    const code = await runCli(["reconcile", ...CONNECT], {
      version: "0.0.0",
      commands: { reconcile: command },
      stdout: { write: (t: string) => out.push(t) },
      stderr: { write: (t: string) => out.push(t) },
      env: { AZDO_TOKEN: TOKEN },
      cwd: dir(),
    });
    expect(code).toBe(2);
    const text = out.join("");
    expect(text).not.toContain("fake-settings: no changes");
    expect(text).toContain("project:acme/Platform fake-settings: 2 errors left declared entries unplanned, and nothing else changes");
  });

  it("3 when one scope fails; the other scopes still run", async () => {
    const policy = "orgs:\n  acme:\n    projects:\n      Platform:\n        pipelineSettings: { enforceJobAuthScope: true }\n      Payments:\n        pipelineSettings: { enforceJobAuthScope: true }\n";
    const r = await reconcile([...CONNECT, "--mode", "apply"], {
      cwd: dir({ "governance.yml": policy }),
      routes: { [SETTINGS]: new AzureDevOpsApiError("GET Platform/_apis/build/generalsettings returned 500", 500, "GET", "x"), "GET Payments/_apis/build/generalsettings": { enforceJobAuthScope: false } },
    });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("returned 500 (fake-settings in project:acme/Platform)");
    expect(r.stdout).toContain("project:acme/Payments fake-settings: applied 1, failed 0");
  });

  it("3 when a change fails", async () => {
    const r = await reconcile([...CONNECT, "--mode", "apply", "--cycles", "fake-settings"], {
      routes: { [SETTINGS]: { enforceJobAuthScope: false }, "PATCH Platform/_apis/build/generalsettings": new Error("conflict") },
    });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("project:acme/Platform fake-settings: update fake-settings Platform failed: conflict");
  });

  it("3 with one error naming the organization when the token is turned away", async () => {
    const denied = new AzureDevOpsAuthError("Azure DevOps organization 'acme' answered GET x with HTTP 401: the identity is missing, expired or lacks access.", "acme", 401);
    const r = await reconcile(CONNECT, { routes: { [SETTINGS]: denied, [GROUPS]: denied } });
    expect(r.code).toBe(3);
    const lines = r.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("organization 'acme'");
    expect(lines[0]).toContain("fake-settings in project:acme/Platform, fake-groups in project:acme/Platform");
  });

  it("3 when the request budget runs out, naming --request-budget", async () => {
    const r = await reconcile([...CONNECT, "--request-budget", "1"], { routes: { [SETTINGS]: {}, [GROUPS]: [] } });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("the request budget of 1 requests is spent before the run finished; raise it with --request-budget <n>");
    expect(r.stderr).toContain("not reached: fake-groups@project:acme/Platform");
  });
});

describe("reconcile exit 2 sends nothing", () => {
  const cases: Array<[string, string[], RegExp, Record<string, string>?, Record<string, string>?]> = [
    ["no --org", ["--token-env", "AZDO_TOKEN"], /missing --org/],
    ["no --token-env", ["--org", "acme"], /missing --token-env/],
    ["an unset token variable", ["--org", "acme", "--token-env", "NOPE"], /--token-env names NOPE, which is not set/],
    ["an Azure DevOps Server URL", ["--org", "https://tfs.example.com/tfs/DefaultCollection", "--token-env", "AZDO_TOKEN"], /Services only/],
    ["an unknown flag", [...CONNECT, "--force"], /unknown flag for reconcile: --force/],
    ["a bad --mode", [...CONNECT, "--mode", "yolo"], /--mode must be dry-run or apply/],
    ["a bad --config-mode", [...CONNECT, "--config-mode", "eval"], /--config-mode must be fold, run or check/],
    ["a removal cap fraction above 1", [...CONNECT, "--removal-cap-fraction", "2"], /--removal-cap-fraction must be a number above 0 and at most 1/],
    ["a removal cap fraction of 0", [...CONNECT, "--removal-cap-fraction", "0"], /--removal-cap-fraction/],
    ["an unknown cycle", [...CONNECT, "--cycles", "fake-settings,nope"], /unknown cycle: nope\. Known cycles: fake-settings, fake-groups, fake-pools/],
    ["no policy file", CONNECT, /no --config given and no governance\.yml or governance\.ts in the working directory/, {}],
    ["a missing --config file", [...CONNECT, "--config", "nope.yml"], /nope\.yml: no such policy file/],
    ["an unknown field", CONNECT, /orgs\.acme\.projects\.Platform\.nope: unknown field/, { "governance.yml": "orgs:\n  acme:\n    projects:\n      Platform:\n        nope: 1\n" }],
    ["an unknown owned name", CONNECT, /orgs\.acme\.owned\[0\]: unknown name/, { "governance.yml": "orgs:\n  acme:\n    owned: [groups]\n" }],
    ["a policy without the organization", CONNECT, /the policy declares no organization named 'acme' \(it declares other\)/, { "governance.yml": "orgs:\n  other: {}\n" }],
  ];
  for (const [what, argv, message, files] of cases) {
    it(what, async () => {
      const r = await reconcile(argv, { cwd: files ? dir(files) : undefined, routes: { [SETTINGS]: {}, [GROUPS]: [] } });
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(message);
      expect(r.stderr.trim().split("\n")).toHaveLength(r.stderr.includes("invalid policy") ? 2 : 1);
      expect(r.client?.calls ?? []).toEqual([]);
    });
  }
});

describe("reconcile flags", () => {
  it("--cycles runs only the named cycles", async () => {
    const r = await reconcile([...CONNECT, "--cycles", "fake-groups"], { routes: { [SETTINGS]: {}, [GROUPS]: [] } });
    expect(r.code).toBe(0);
    expect(r.client!.calls.map((c) => c.path)).toEqual(["Platform/_apis/distributedtask/variablegroups"]);
    expect(r.stdout).not.toContain("fake-settings");
  });

  it("reads --config relative to the working directory, and a .ts policy", async () => {
    const cwd = dir({ "policy.ts": 'export default { orgs: { acme: { projects: { Platform: { pipelineSettings: { enforceJobAuthScope: true } } } } } };\n' });
    const r = await reconcile([...CONNECT, "--config", "policy.ts", "--cycles", "fake-settings"], { cwd, routes: { [SETTINGS]: { enforceJobAuthScope: false } } });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/enforceJobAuthScope: false -> true <- direct/);
  });

  it("reports a cycle no scope declares, and an empty run", async () => {
    const r = await reconcile(CONNECT, { cwd: dir({ "governance.yml": "orgs:\n  acme: {}\n" }) });
    expect(r.code).toBe(0);
    expect(r.client!.calls).toEqual([]);
    expect(r.stdout).toContain("fake-settings: no scope declares its section, so it sent nothing");
    expect(r.stdout).toContain("nothing to reconcile");
  });

  it("names the other organizations of the policy, which this run leaves alone", async () => {
    const r = await reconcile(CONNECT, { cwd: dir({ "governance.yml": "orgs:\n  acme: {}\n  other: {}\n" }) });
    expect(r.stdout).toContain("orgs.other is not reconciled in this run: --org names acme");
  });

  it("--help prints the reconcile flags and the exit codes", async () => {
    const r = await reconcile(["--help"]);
    expect(r.code).toBe(0);
    for (const flag of ["--config", "--config-mode", "--mode", "--cycles", "--org", "--token-env", "--auth", "--removal-cap-fraction", "--allow-guardrail-override", "--request-budget"]) {
      expect(r.stdout).toContain(flag);
    }
    expect(r.stdout).toContain("Exit codes: 0");
  });

  it("parseReconcileArgs takes flag=value, and refuses a repeated flag", () => {
    expect(parseReconcileArgs(["--mode=apply", "--cycles=a,b"])).toMatchObject({ mode: "apply", cycles: ["a", "b"] });
    expect(() => parseReconcileArgs(["--mode", "apply", "--mode", "apply"])).toThrow(ReconcileArgError);
    expect(() => parseReconcileArgs(["extra"])).toThrow(/unexpected argument/);
  });

  it("selectCycles keeps registry order and lists the known names, or (none)", () => {
    expect(selectCycles(CYCLES, ["fake-pools", "fake-settings"]).map((c) => c.name)).toEqual(["fake-settings", "fake-pools"]);
    expect(() => selectCycles({}, ["x"])).toThrow("unknown cycle: x. Known cycles: (none)");
  });

  it("is registered as a command", () => {
    expect(COMMAND_REGISTRY.reconcile?.name).toBe("reconcile");
  });
});
