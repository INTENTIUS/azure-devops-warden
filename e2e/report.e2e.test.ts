/**
 * `report` against the mock, through the built CLI: it names every setting
 * the warden cannot hold, its held counts equal a dry run's, and the mock's
 * request log holds no write.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import { API_URL_ENV } from "../src/auth/options.js";
import { NOT_HELD } from "../src/report/not-held.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let mock: RunningMock;
beforeAll(async () => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` first`);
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
        description: Platform team
        repos:
          api:
            defaultBranch: trunk
        pipelineSettings:
          enforceJobAuthScope: true
`;

function policyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-report-"));
  writeFileSync(join(dir, "governance.yml"), POLICY);
  return dir;
}

async function cli(cwd: string, command: string, extra: string[]) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  const args = [CLI, command, "--org", "acme", "--token-env", "AZDO_TOKEN", "--auth", "bearer", ...extra];
  try {
    const { stdout, stderr } = await run(process.execPath, args, { env, cwd });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("report through the built CLI", () => {
  it("names every setting the warden cannot hold and sends no write", async () => {
    const dir = policyDir();
    await mock.control.clearLog();
    const r = await cli(dir, "report", []);
    expect(r.code).toBe(0);
    for (const row of NOT_HELD) {
      expect(r.stdout).toContain(row.setting);
      expect(r.stdout).toContain(row.page);
    }
    const log = (await mock.control.log()) as { method: string; path: string }[];
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((e) => e.method !== "GET")).toEqual([]);
  });

  it("json validates against the schema and its counts equal a dry run's", async () => {
    const dir = policyDir();
    const r = await cli(dir, "report", ["--format", "json"]);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.stdout);
    const schema = JSON.parse(readFileSync(fileURLToPath(new URL("../schemas/report.schema.json", import.meta.url)), "utf-8"));
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);

    const dry = await cli(dir, "reconcile", ["--mode", "dry-run"]);
    expect(dry.code).toBe(0);
    for (const h of report.held as { scope: string; cycle: string; drifted: { create: number; update: number; delete: number } }[]) {
      const { create, update, delete: del } = h.drifted;
      const line = `${h.scope} ${h.cycle}: ${create + update + del === 0 ? "no changes" : `${create} to create, ${update} to update, ${del} to delete`}`;
      expect(dry.stdout).toContain(line);
    }
    expect(report.held.length).toBeGreaterThan(0);
  });
});
