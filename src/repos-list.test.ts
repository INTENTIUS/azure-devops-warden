/**
 * The repository list `repos` writes: its shape, the URL rules, and how
 * chant's `--forge-repos` reader and WSP014/WSP015 take it. This repository
 * pins an earlier chant that matches Azure DevOps URLs by host and path as
 * written, so the checks here use HTTPS members; the release that reads SSH
 * and the other Azure DevOps forms is covered in e2e/repos.e2e.test.ts.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseForgeRepos } from "@intentius/chant/workspace/checks/org";
import { runDeclarationChecks } from "@intentius/chant/workspace/checks";
import { fakeClient, makeBudget } from "./cycles/_testutil.js";
import { forgeRepoList, pickProjects, repoUrl, UnknownProjectError } from "./repos-list.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE = "https://dev.azure.com/acme";

const repo = (project: string, name: string, extra: Record<string, unknown> = {}) => ({
  name,
  remoteUrl: `${BASE}/${project}/_git/${name}`,
  isDisabled: false,
  ...extra,
});

/** acme has Platform (api, web, a disabled legacy) and Data (pipelines). */
const client = () =>
  fakeClient({
    "GET _apis/projects": [{ name: "Platform" }, { name: "Data" }],
    "GET Platform/_apis/git/repositories": [repo("Platform", "web"), repo("Platform", "legacy", { isDisabled: true }), repo("Platform", "api")],
    "GET Data/_apis/git/repositories": [repo("Data", "pipelines")],
  });

const written = async (projects?: string[]) => `${JSON.stringify(await forgeRepoList(client(), makeBudget(), projects), null, 2)}\n`;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function orgWorkspace(urls: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "adw-repos-"));
  roots.push(root);
  const members = Object.entries(urls).map(([name, url]) => ({ name, kind: "repo", repo: { url, rev: SHA } }));
  writeFileSync(join(root, "chant.workspace.json"), JSON.stringify({ name: "acme", schema: 1, scope: "org", members }));
  return root;
}

async function forgeFindings(root: string, text: string) {
  const report = await runDeclarationChecks(root, (f) => f, { forgeRepos: parseForgeRepos(text, "forge.json") });
  return report.diagnostics.filter((d) => d.ruleId === "WSP014" || d.ruleId === "WSP015");
}

describe("forgeRepoList", () => {
  it("writes { forge, org, repos } sorted by url, disabled repos marked archived", async () => {
    expect(JSON.parse(await written())).toEqual({
      forge: "azure-devops",
      org: "acme",
      repos: [
        { url: `${BASE}/Data/_git/pipelines` },
        { url: `${BASE}/Platform/_git/api` },
        { url: `${BASE}/Platform/_git/legacy`, archived: true },
        { url: `${BASE}/Platform/_git/web` },
      ],
    });
  });

  it("lists only the named projects, and reads nothing from the others", async () => {
    const c = client();
    const list = await forgeRepoList(c, makeBudget(), ["data"]);
    expect(list.repos).toEqual([{ url: `${BASE}/Data/_git/pipelines` }]);
    expect(c.calls.map((x) => x.path)).toEqual(["_apis/projects", "Data/_apis/git/repositories"]);
  });

  it("sends only GET requests", async () => {
    const c = client();
    await forgeRepoList(c, makeBudget());
    expect(c.writes()).toEqual([]);
  });

  it("refuses a project the identity cannot read, before it reads any repository", async () => {
    const c = client();
    await expect(forgeRepoList(c, makeBudget(), ["Platform", "Ghost"])).rejects.toThrow(UnknownProjectError);
    expect(c.calls).toHaveLength(1);
  });

  it("lets the error of a project's repository list through instead of reading it as empty", async () => {
    const c = fakeClient({ "GET _apis/projects": [{ name: "Platform" }] });
    await expect(forgeRepoList(c, makeBudget())).rejects.toThrow(/404/);
  });
});

describe("chant's --forge-repos reader and checks", () => {
  it("reads the list back", async () => {
    expect(parseForgeRepos(await written(), "forge.json").repos).toEqual([
      { url: `${BASE}/Data/_git/pipelines`, archived: false },
      { url: `${BASE}/Platform/_git/api`, archived: false },
      { url: `${BASE}/Platform/_git/legacy`, archived: true },
      { url: `${BASE}/Platform/_git/web`, archived: false },
    ]);
  });

  it("passes against an org workspace with the same repos, declared with .git and a user part", async () => {
    const root = orgWorkspace({
      pipelines: `${BASE}/Data/_git/pipelines`,
      api: `https://acme@dev.azure.com/acme/Platform/_git/api`,
      web: `${BASE}/Platform/_git/web.git`,
    });
    expect(await forgeFindings(root, await written())).toEqual([]);
  });

  it("gives WSP014 for a repo the declaration lacks and WSP015 for one the list no longer has", async () => {
    const root = orgWorkspace({
      pipelines: `${BASE}/Data/_git/pipelines`,
      api: `${BASE}/Platform/_git/api`,
      gone: `${BASE}/Platform/_git/gone`,
    });
    const findings = await forgeFindings(root, await written());
    expect(findings.map((d) => d.ruleId).sort()).toEqual(["WSP014", "WSP015"]);
    expect(findings.find((d) => d.ruleId === "WSP014")!.message).toContain("/Platform/_git/web");
    expect(findings.find((d) => d.ruleId === "WSP015")!.entity).toBe("gone");
  });
});

describe("repoUrl", () => {
  it("strips a user part", () => {
    expect(repoUrl({ name: "api", remoteUrl: `https://acme@dev.azure.com/acme/Platform/_git/api` }, "acme", "Platform")).toBe(`${BASE}/Platform/_git/api`);
  });
  it("puts the project into the short form the reference shows for a repo named like its project", () => {
    expect(repoUrl({ name: "Platform", remoteUrl: `${BASE}/_git/Platform` }, "acme", "Platform")).toBe(`${BASE}/Platform/_git/Platform`);
  });
  it("keeps percent-encoding in a name with a space", () => {
    expect(repoUrl({ name: "my repo", remoteUrl: `${BASE}/My%20Project/_git/my%20repo` }, "acme", "My Project")).toBe(`${BASE}/My%20Project/_git/my%20repo`);
  });
  it("builds the URL from the names when remoteUrl is absent", () => {
    expect(repoUrl({ name: "my repo" }, "acme", "My Project")).toBe(`${BASE}/My%20Project/_git/my%20repo`);
  });
});

describe("pickProjects", () => {
  it("returns every project without a request, the named ones in the organization's spelling otherwise", () => {
    expect(pickProjects(["Platform", "Data"], undefined)).toEqual(["Platform", "Data"]);
    expect(pickProjects(["Platform", "Data"], ["data", "DATA"])).toEqual(["Data"]);
  });
  it("names every unknown project", () => {
    expect(() => pickProjects(["Platform"], ["x", "y"])).toThrow(/unknown projects: x, y/);
  });
});
