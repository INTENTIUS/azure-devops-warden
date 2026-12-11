/**
 * The live suite: the warden's cycles against a real Azure DevOps Services
 * organization. A person starts it with `just e2e-live`, which asks them to
 * type `run`. It creates, changes and deletes objects in one throwaway
 * project; e2e/README.md lists the variables, the permissions the identity
 * needs and what the run creates.
 *
 *   AZURE_DEVOPS_WARDEN_LIVE_ORG        the organization name
 *   AZURE_DEVOPS_WARDEN_LIVE_TOKEN      a Microsoft Entra access token (or a PAT with _AUTH=pat)
 *   AZURE_DEVOPS_WARDEN_LIVE_AUTH       bearer (default) or pat
 *   AZURE_DEVOPS_WARDEN_LIVE_PROJECT    the throwaway project every object is created in
 *
 * Without the organization, token and project it skips with one line saying so.
 * Every object it creates is named `adw-<run id>-...`; it deletes only those.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createRequestBudget } from "../../src/auth/budget.js";
import { clientFromConnection } from "../../src/auth/client.js";
import { parseConnectionFlags } from "../../src/auth/options.js";
import { defineScenarios, defineSignInScenarios, liveFixtures, listProjects, listRepos, readPolicyTypes, type Target } from "../scenarios.js";

const ORG = process.env.AZURE_DEVOPS_WARDEN_LIVE_ORG;
const PROJECT = process.env.AZURE_DEVOPS_WARDEN_LIVE_PROJECT;
const TOKEN = process.env.AZURE_DEVOPS_WARDEN_LIVE_TOKEN;
const AUTH = process.env.AZURE_DEVOPS_WARDEN_LIVE_AUTH ?? "bearer";
const ready = Boolean(ORG && PROJECT && TOKEN);

const SKIP_REASON = "live suite skipped: set AZURE_DEVOPS_WARDEN_LIVE_ORG, AZURE_DEVOPS_WARDEN_LIVE_TOKEN and AZURE_DEVOPS_WARDEN_LIVE_PROJECT";
const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

let built: Target | undefined;
/** The target, made on first use so that a skipped suite builds nothing. */
function getTarget(): Target {
  return (built ??= buildTarget());
}

function buildTarget(): Target {
  if (!["bearer", "pat"].includes(AUTH)) throw new Error("AZURE_DEVOPS_WARDEN_LIVE_AUTH must be bearer or pat");
  if (process.env.AZURE_DEVOPS_WARDEN_API_URL) throw new Error("unset AZURE_DEVOPS_WARDEN_API_URL for the live suite");
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing; run \`npm run build\` (just e2e-live does)`);
  const target: Target = {
    kind: "live",
    org: ORG!,
    project: PROJECT!,
    prefix: `adw-${randomBytes(3).toString("hex")}`,
    baseUrl: "https://dev.azure.com",
    settleMs: 3000,
    authorization: AUTH === "pat" ? `Basic ${Buffer.from(`:${TOKEN}`).toString("base64")}` : `Bearer ${TOKEN}`,
    cli: CLI,
    cliEnv: { AZDO_TOKEN: TOKEN! },
    cliArgs: ["--auth", AUTH],
    fixtures: liveFixtures(getTarget),
  };
  return target;
}

describe.skipIf(!ready)("live organization", () => {
  function client() {
    const { connection } = parseConnectionFlags(["--org", ORG!, "--token-env", "AZURE_DEVOPS_WARDEN_LIVE_TOKEN", "--auth", AUTH], process.env);
    return clientFromConnection(connection);
  }

  describe("read only", () => {
    it("lists the organization's projects", async () => {
      const projects = await listProjects(client(), createRequestBudget(50));
      expect(projects.map((p) => p.name)).toContain(PROJECT);
    });

    it("resolves the project and lists its repositories", async () => {
      const { projectId, repos } = await listRepos(client(), createRequestBudget(50), PROJECT!);
      expect(projectId).toMatch(/^[0-9a-f-]{36}$/);
      for (const r of repos) expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("finds every policy type the policy cycles name in the project's policy/types", async () => {
      expect(await readPolicyTypes(client(), createRequestBudget(10), PROJECT!)).toEqual([
        "build-validation",
        "case-enforcement",
        "comment-resolution",
        "maximum-file-size",
        "merge-strategy",
        "minimum-reviewers",
        "path-length",
        "required-reviewers",
        "reserved-names",
        "status-check",
        "work-item-linking",
      ]);
    });
  });

  describe("sign-in", () => {
    defineSignInScenarios(getTarget);
  });

  // Created objects carry the run's prefix; the same scenarios run against the mock in e2e/scenarios.e2e.test.ts.
  describe("cycles", () => {
    defineScenarios(getTarget);
  });
});

describe.skipIf(ready)(SKIP_REASON, () => {
  it.skip("needs a real organization", () => {});
});
