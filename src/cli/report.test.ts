import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeClient } from "../cycles/_testutil.js";
import { NOT_HELD } from "../report/not-held.js";
import { runCli } from "./run.js";
import { parseReportArgs, reportCommand, ReportArgError } from "./report.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } };
}

const POLICY = "orgs:\n  acme:\n    projects:\n      Platform:\n        pipelineSettings:\n          enforceJobAuthScope: true\n";

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "adw-report-"));
  writeFileSync(join(d, "governance.yml"), POLICY);
  return d;
}

async function run(argv: string[], routes: Record<string, unknown>, cwd = dir()) {
  const io = capture();
  const client = fakeClient(routes);
  const code = await runCli(["report", ...argv], { version: "1", commands: { report: reportCommand({ client: () => client }) }, ...io, env: { TOK: "secret-token" }, cwd });
  return { code, out: io.out.join(""), err: io.err.join(""), client, cwd };
}

const ok = {
  "GET _apis/projects": [{ id: "p", name: "Platform" }],
  "GET Platform/_apis/build/generalsettings": { enforceJobAuthScope: false },
};

describe("parseReportArgs", () => {
  it("defaults to Markdown and takes --format, --out and --config", () => {
    expect(parseReportArgs([])).toEqual({ configMode: "fold", format: "md" });
    expect(parseReportArgs(["--format=json", "--out", "r.json", "--config", "g.yml"])).toMatchObject({ format: "json", out: "r.json", config: "g.yml" });
  });
  it("refuses an unknown format, an unknown flag and a repeat", () => {
    for (const argv of [["--format", "xml"], ["--cycles", "a"], ["--out", "a", "--out", "b"], ["x"]]) expect(() => parseReportArgs(argv)).toThrow(ReportArgError);
  });
});

describe("report command", () => {
  const args = ["--org", "acme", "--token-env", "TOK"];

  it("prints Markdown by default, exits 0 on drift, sends only reads and never prints the token", async () => {
    const r = await run(args, ok);
    expect(r.code).toBe(0);
    expect(r.out).toContain("pipeline-settings");
    for (const row of NOT_HELD) expect(r.out).toContain(row.setting);
    expect(r.client.writes()).toEqual([]);
    expect(r.out + r.err).not.toContain("secret-token");
  });

  it("writes JSON to --out", async () => {
    const d = dir();
    const r = await run([...args, "--format", "json", "--out", "out/r.json"], ok, d);
    expect(r.code).toBe(0);
    const body = JSON.parse(readFileSync(join(d, "out/r.json"), "utf-8"));
    expect(body.notHeld).toHaveLength(NOT_HELD.length);
  });

  it("exits 3 when a read failed, and still writes the report", async () => {
    const r = await run(args, { ...ok, "GET Platform/_apis/build/generalsettings": new Error("boom") });
    expect(r.code).toBe(3);
    expect(r.out).toContain("Reads that failed");
  });

  it("exits 2 for an organization the policy does not declare", async () => {
    const r = await run(["--org", "other", "--token-env", "TOK"], ok);
    expect(r.code).toBe(2);
    expect(r.client.calls).toEqual([]);
  });
});
