/**
 * The live suite: the hermetic suite's read-only scenarios against a real
 * Azure DevOps Services organization. A person starts it with `just e2e-live`,
 * which asks them to type `run`.
 *
 *   AZURE_DEVOPS_WARDEN_LIVE_ORG        the organization name
 *   AZURE_DEVOPS_WARDEN_LIVE_TOKEN      a Microsoft Entra access token (or a PAT with _AUTH=pat)
 *   AZURE_DEVOPS_WARDEN_LIVE_AUTH       bearer (default) or pat
 *   AZURE_DEVOPS_WARDEN_LIVE_PROJECT    a project to read repositories from
 *
 * Without the organization, token and project it skips with one line saying so.
 */

import { describe, expect, it } from "vitest";
import { createRequestBudget } from "../../src/auth/budget.js";
import { clientFromConnection } from "../../src/auth/client.js";
import { parseConnectionFlags } from "../../src/auth/options.js";
import { listProjects, listRepos, readPolicyTypes } from "../scenarios.js";

const ORG = process.env.AZURE_DEVOPS_WARDEN_LIVE_ORG;
const PROJECT = process.env.AZURE_DEVOPS_WARDEN_LIVE_PROJECT;
const HAS_TOKEN = Boolean(process.env.AZURE_DEVOPS_WARDEN_LIVE_TOKEN);
const ready = Boolean(ORG && PROJECT && HAS_TOKEN);

const SKIP_REASON = "live suite skipped: set AZURE_DEVOPS_WARDEN_LIVE_ORG, AZURE_DEVOPS_WARDEN_LIVE_TOKEN and AZURE_DEVOPS_WARDEN_LIVE_PROJECT";

describe.skipIf(!ready)("live organization (read only)", () => {
  function client() {
    const { connection } = parseConnectionFlags(
      ["--org", ORG!, "--token-env", "AZURE_DEVOPS_WARDEN_LIVE_TOKEN", "--auth", process.env.AZURE_DEVOPS_WARDEN_LIVE_AUTH ?? "bearer"],
      process.env,
    );
    if (connection.apiUrl) throw new Error("unset AZURE_DEVOPS_WARDEN_API_URL for the live suite");
    return clientFromConnection(connection);
  }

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

describe.skipIf(ready)(SKIP_REASON, () => {
  it.skip("needs a real organization", () => {});
});
