/**
 * The built CLI (dist/cli.js) against the mock. Part of the hermetic suite;
 * `just e2e` builds first.
 *
 * The CLI has no command that talks to Azure DevOps yet, so this file proves
 * the harness: the built bundle starts, the mock is reachable through
 * AZURE_DEVOPS_WARDEN_API_URL, and nothing in the output carries the token.
 * The `reconcile` scenarios are listed below as todo; the reconcile command
 * fills them in.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { API_URL_ENV } from "../src/auth/options.js";
import { startMock, type RunningMock } from "./mock-azure-devops/server.mjs";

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

/** Run the built CLI with only the variables a pipeline would set: no PAT variable. */
async function cli(args: string[]) {
  const env = { PATH: process.env.PATH ?? "", AZDO_TOKEN: mock.tokens.bearer, [API_URL_ENV]: mock.url };
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("the built CLI", () => {
  it("starts, prints its version and help, and sends nothing to the API", async () => {
    const version = await cli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: azure-devops-warden");
    expect(await mock.control.log()).toEqual([]);
    expect(version.stdout + version.stderr + help.stdout + help.stderr).not.toContain(mock.tokens.bearer);
  });

  // Filled in by the reconcile command:
  it.todo("reconcile runs with --auth bearer and no PAT variable set, and the mock log shows bearer auth");
  it.todo("reconcile without --org or --token-env exits 2 naming the flag");
  it.todo("reconcile against an Azure DevOps Server URL exits 2 saying Services only");
  it.todo("reconcile after a 401 from the mock exits 3 with one error naming the organization");
  it.todo("reconcile --request-budget 1 stops with a message naming --request-budget");
  it.todo("reconcile --plan-json output and stderr never contain the token");
  it.todo("drift: seed, apply, change on the mock, dry-run shows drift and sends no write, apply, dry-run is empty");
});
