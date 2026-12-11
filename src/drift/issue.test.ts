/**
 * `reconcile --drift-issue` (INTENTIUS/chant#5612): one issue kept by chant's
 * keepDriftIssue through chant's forge client, for GitHub, GitLab and Forgejo.
 * The forge's issue API is an in-memory fake behind an injected fetch, and the
 * organization is the fake client the command tests use; nothing leaves the
 * process.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { DriftRecord } from "@intentius/chant/drift-record";
import type { ForgeFetch } from "@intentius/chant/pr-forge";
import { fakeClient, fakeGroupsCycle, fakePoolsCycle, fakeSettingsCycle, type FakeAnswer, type FakeClient } from "../cycles/_testutil.js";
import { reconcileCommand, parseReconcileArgs } from "../cli/reconcile.js";
import { runCli } from "../cli/run.js";
import {
  AZURE_REPOS_REFUSAL,
  describeDriftIssue,
  driftIssueEnvironment,
  driftIssueForge,
  isAzureReposHost,
  keepGovernanceDriftIssue,
  policyRepository,
  splitRepoUrl,
} from "./issue.js";
import { governanceDrift } from "./reader.js";

const at = "2026-12-01T09:00:00.000Z";
const FORGE_TOKEN = "forge-t0ken-value";
const AZDO_TOKEN = "azdo-s3cr3t-value";

type Kind = "github" | "gitlab" | "forgejo";

interface Issue {
  number: number;
  title: string;
  body: string;
  open: boolean;
  comments: string[];
}

/** The issue API of one forge for one repository, in memory. `urls` is every request, for what the fake saw. */
function fakeForge(kind: Kind, host: string, repo: string) {
  const issues: Issue[] = [];
  const urls: string[] = [];
  const tokens = new Set<string>();
  const json = (status: number, v: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(v) });
  const root =
    kind === "github"
      ? host === "github.com"
        ? "https://api.github.com"
        : `https://${host}/api/v3`
      : kind === "gitlab"
        ? `https://${host}/api/v4`
        : `https://${host}/api/v1`;
  const base = kind === "gitlab" ? `${root}/projects/${encodeURIComponent(repo)}` : `${root}/repos/${repo}`;
  const view = (i: Issue) =>
    kind === "gitlab"
      ? { iid: i.number, title: i.title, description: i.body, state: i.open ? "opened" : "closed", web_url: `https://${host}/${repo}/-/issues/${i.number}`, created_at: at }
      : { number: i.number, id: i.number + 1000, title: i.title, body: i.body, state: i.open ? "open" : "closed", html_url: `https://${host}/${repo}/issues/${i.number}`, created_at: at };
  const fetch: ForgeFetch = async (url, init) => {
    urls.push(`${init.method} ${url}`);
    const auth = init.headers["PRIVATE-TOKEN"] ?? init.headers.Authorization ?? init.headers.authorization ?? "";
    tokens.add(String(auth));
    if (!url.startsWith(`${base}/issues`)) return json(404, { message: "not found" });
    const rest = url.slice(`${base}/issues`.length);
    const body = init.body ? JSON.parse(init.body) : {};
    const text = body.body ?? body.description;
    if (init.method === "GET" && rest.startsWith("?")) {
      const page = new URL(url).searchParams.get("page");
      return json(200, page === "1" ? issues.filter((i) => i.open).map(view) : []);
    }
    if (init.method === "POST" && rest === "") {
      const i: Issue = { number: issues.length + 1, title: body.title, body: text, open: true, comments: [] };
      issues.push(i);
      return json(201, view(i));
    }
    const m = /^\/(\d+)(\/comments|\/notes)?$/.exec(rest);
    const i = m ? issues.find((x) => x.number === Number(m[1])) : undefined;
    if (!i) return json(404, { message: "not found" });
    if (init.method === "POST" && m![2]) {
      i.comments.push(body.body);
      return json(201, { id: 1, body: body.body });
    }
    if (init.method === "PATCH" || init.method === "PUT") {
      if (body.title !== undefined) i.title = body.title;
      if (text !== undefined) i.body = text;
      if (body.state === "closed" || body.state_event === "close") i.open = false;
      return json(200, view(i));
    }
    return json(405, {});
  };
  return { issues, urls, tokens, fetch };
}

const record = (address: string, status: DriftRecord["status"], extra: Partial<DriftRecord> = {}): DriftRecord => ({
  member: "governance",
  engine: "warden",
  address,
  node: null,
  observedAt: at,
  read: "live-read",
  status,
  evidence: { tool: "azure-devops-warden" },
  ...extra,
});

const FORGES: Array<{ kind: Kind; host: string; repo: string; env: Record<string, string> }> = [
  { kind: "github", host: "github.com", repo: "acme/governance", env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/governance", GITHUB_TOKEN: FORGE_TOKEN } },
  { kind: "gitlab", host: "gitlab.example.com", repo: "acme/platform/governance", env: { GITLAB_CI: "true", CI_SERVER_URL: "https://gitlab.example.com", CI_PROJECT_PATH: "acme/platform/governance", GITLAB_TOKEN: FORGE_TOKEN } },
  {
    kind: "forgejo",
    host: "forgejo.example.com",
    repo: "acme/governance",
    env: { FORGEJO_ACTIONS: "true", GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "acme/governance", GITHUB_SERVER_URL: "https://forgejo.example.com", GITHUB_API_URL: "https://forgejo.example.com/api/v1", FORGEJO_TOKEN: FORGE_TOKEN },
  },
];

describe("keepGovernanceDriftIssue through each forge kind", () => {
  test.each(FORGES)("$kind: opens one issue, leaves it, updates it and closes it", async ({ kind, host, repo, env }) => {
    const fake = fakeForge(kind, host, repo);
    const where = policyRepository({ env, ...(kind === "gitlab" ? {} : {}) });
    expect(where.kind).toBe("forge");
    if (where.kind !== "forge") return;
    expect(where.target).toMatchObject({ kind, repo, host });
    const forge = driftIssueForge(where.target, fake.fetch);
    const environment = driftIssueEnvironment("Acme");
    expect(environment).toBe("dev.azure.com/acme");
    const drift = [
      record("project/acme/Platform", "drifted", { attributes: [{ path: "pipelineSettings.enforceJobAuthScope", before: true, after: false }] }),
      record("org/acme", "drifted", { attributes: [{ path: "service-connection[#deploy].authorization", sensitive: true }] }),
      record("project/acme/Other", "in-sync"),
    ];

    const opened = await keepGovernanceDriftIssue(forge, { environment, records: drift, observedAt: at });
    expect(opened.action).toBe("opened");
    expect(fake.issues).toHaveLength(1);
    const issue = fake.issues[0];
    expect(issue.title).toBe("Governance drift on dev.azure.com/acme");
    expect(issue.body.split("\n")[0]).toBe("<!-- azure-devops-warden:drift dev.azure.com/acme -->");
    expect(issue.body).toContain("`project/acme/Platform` | drifted");
    expect(issue.body).toContain("`org/acme` | drifted");
    expect(issue.body).toContain("`service-connection[#deploy].authorization` (sensitive)");
    expect(issue.body).not.toContain("project/acme/Other");
    expect(issue.body).toContain("azure-devops-warden reconcile --mode apply");
    expect([...fake.tokens].every((t) => t.includes(FORGE_TOKEN))).toBe(true);

    expect((await keepGovernanceDriftIssue(forge, { environment, records: drift })).action).toBe("unchanged");
    expect(fake.issues).toHaveLength(1);

    expect((await keepGovernanceDriftIssue(forge, { environment, records: [drift[0]] })).action).toBe("updated");
    expect(fake.issues[0].body).not.toContain("org/acme");

    const unread = record("project/acme/Platform", "not-observed", { unobserved: { reason: "read-failed", detail: "500" } });
    expect((await keepGovernanceDriftIssue(forge, { environment, records: [unread] })).action).toBe("left");
    expect(fake.issues[0].open).toBe(true);

    expect((await keepGovernanceDriftIssue(forge, { environment, records: [record("project/acme/Platform", "in-sync")], observedAt: at })).action).toBe("closed");
    expect(fake.issues[0].open).toBe(false);
    expect((await keepGovernanceDriftIssue(forge, { environment, records: [] })).action).toBe("none");
  });
});

describe("policyRepository", () => {
  test("Azure Repos, from the pipeline's variables or the remote, is refused whatever else is set", () => {
    const refused = (input: Parameters<typeof policyRepository>[0]) => policyRepository(input).kind;
    expect(refused({ env: { BUILD_REPOSITORY_PROVIDER: "TfsGit" } })).toBe("azure-repos");
    expect(refused({ env: { BUILD_REPOSITORY_PROVIDER: "TfsVersionControl" } })).toBe("azure-repos");
    expect(refused({ env: { BUILD_REPOSITORY_URI: "https://fabrikamfiber@dev.azure.com/fabrikamfiber/_git/Scripts" } })).toBe("azure-repos");
    expect(refused({ env: {}, remoteUrl: "https://acme@dev.azure.com/acme/Platform/_git/governance" })).toBe("azure-repos");
    expect(refused({ env: {}, remoteUrl: "git@ssh.dev.azure.com:v3/acme/Platform/governance" })).toBe("azure-repos");
    expect(refused({ env: {}, remoteUrl: "https://acme.visualstudio.com/Platform/_git/governance" })).toBe("azure-repos");
    expect(refused({ env: {}, remoteUrl: "acme@vs-ssh.visualstudio.com:v3/acme/Platform/governance" })).toBe("azure-repos");
    expect(refused({ env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "a/b", GITHUB_TOKEN: "t" }, remoteUrl: "https://dev.azure.com/acme/P/_git/r", repo: "a/b" })).toBe("azure-repos");
  });

  test("hosts and remote forms", () => {
    for (const h of ["dev.azure.com", "ssh.dev.azure.com", "acme.visualstudio.com", "vs-ssh.visualstudio.com"]) expect(isAzureReposHost(h)).toBe(true);
    for (const h of ["github.com", "notvisualstudio.com", "dev.azure.com.evil.example"]) expect(isAzureReposHost(h)).toBe(false);
    expect(splitRepoUrl("git@github.com:acme/gov.git")).toEqual({ host: "github.com", path: "acme/gov" });
    expect(splitRepoUrl("ssh://git@gitlab.example.com:2222/acme/sub/gov.git")).toEqual({ host: "gitlab.example.com", path: "acme/sub/gov" });
    expect(splitRepoUrl("https://user:pw@GitHub.com/acme/gov")).toEqual({ host: "github.com", path: "acme/gov" });
  });

  test("an Azure Pipelines job on a GitHub repository gives owner/name, the pipeline's page and the forge token", () => {
    const where = policyRepository({
      env: {
        BUILD_REPOSITORY_PROVIDER: "GitHub",
        BUILD_REPOSITORY_NAME: "acme/governance",
        BUILD_REPOSITORY_URI: "https://github.com/acme/governance",
        SYSTEM_COLLECTIONURI: "https://dev.azure.com/acme/",
        SYSTEM_TEAMPROJECT: "Platform",
        BUILD_BUILDID: "42",
        GITHUB_TOKEN: FORGE_TOKEN,
        AZDO_TOKEN,
      },
    });
    expect(where).toMatchObject({
      kind: "forge",
      target: { kind: "github", apiBase: "https://api.github.com", repo: "acme/governance", token: FORGE_TOKEN, tokenSource: "GITHUB_TOKEN", runUrl: "https://dev.azure.com/acme/Platform/_build/results?buildId=42" },
    });
  });

  test("a remote on a known host, or on another host with --drift-issue-forge, and the flags", () => {
    expect(policyRepository({ env: { GITLAB_TOKEN: FORGE_TOKEN }, remoteUrl: "git@gitlab.com:acme/sub/gov.git" })).toMatchObject({
      kind: "forge",
      target: { kind: "gitlab", apiBase: "https://gitlab.com/api/v4", repo: "acme/sub/gov", tokenHeader: "PRIVATE-TOKEN" },
    });
    expect(policyRepository({ env: { FORGEJO_TOKEN: FORGE_TOKEN }, remoteUrl: "https://code.example.com/acme/gov.git" })).toMatchObject({ kind: "error", message: expect.stringContaining("--drift-issue-forge") });
    expect(policyRepository({ env: { FORGEJO_TOKEN: FORGE_TOKEN }, remoteUrl: "https://code.example.com/acme/gov.git", forge: "forgejo" })).toMatchObject({
      kind: "forge",
      target: { kind: "forgejo", apiBase: "https://code.example.com/api/v1", repo: "acme/gov" },
    });
    expect(policyRepository({ env: { GITHUB_TOKEN: "x", MY_TOKEN: FORGE_TOKEN }, remoteUrl: "https://github.com/acme/gov", repo: "acme/other", tokenEnv: "MY_TOKEN" })).toMatchObject({
      target: { repo: "acme/other", token: FORGE_TOKEN, tokenSource: "MY_TOKEN" },
    });
    expect(policyRepository({ env: {}, remoteUrl: "https://github.com/acme/gov", forge: "bitbucket" })).toMatchObject({ kind: "error" });
  });

  test("a missing token or no repository at all is an error that names what to set", () => {
    expect(policyRepository({ env: {}, remoteUrl: "https://github.com/acme/gov" })).toMatchObject({ kind: "error", message: expect.stringContaining("GITHUB_TOKEN") });
    expect(policyRepository({ env: {} })).toMatchObject({ kind: "error", message: expect.stringContaining("policy's repository") });
  });
});

describe("drift issue records", () => {
  test("are the drift reader's, by graph node id", () => {
    const { records } = governanceDrift({
      member: "governance",
      observedAt: at,
      policy: { orgs: { acme: { projects: { Platform: { pipelineSettings: { enforceJobAuthScope: true } } } } } },
      changeSets: [
        {
          org: "project:acme/Platform",
          entries: [{ kind: "update", resourceType: "fake-settings", key: "Platform", before: {}, after: {}, fields: [{ field: "enforceJobAuthScope", before: false, after: true }] }],
        },
      ],
    });
    expect(records.find((r) => r.status === "drifted")?.address).toMatch(/^project\/acme\/Platform/);
  });

  test("one line says what was done", () => {
    expect(describeDriftIssue({ action: "opened", number: 4, url: "https://github.com/acme/gov/issues/4", marker: "m" })).toBe("Drift issue: opened #4 https://github.com/acme/gov/issues/4");
  });
});

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

const SETTINGS = "GET Platform/_apis/build/generalsettings";
const GROUPS = "GET Platform/_apis/distributedtask/variablegroups";
const POLICY = "orgs:\n  acme:\n    projects:\n      Platform:\n        pipelineSettings:\n          enforceJobAuthScope: true\n";
const CONNECT = ["--org", "acme", "--token-env", "AZDO_TOKEN"];

// One directory for every run, so the member the records name (the directory's name) is the same each time.
const DIR = mkdtempSync(join(tmpdir(), "adw-drift-issue-"));

async function reconcile(
  argv: string[],
  opts: { env?: Record<string, string | undefined>; routes?: Record<string, FakeAnswer>; fetch?: ForgeFetch; remote?: string } = {},
) {
  writeFileSync(join(DIR, "governance.yml"), POLICY);
  const out: string[] = [];
  const err: string[] = [];
  let client: FakeClient | undefined;
  const command = reconcileCommand({
    cycles: { [fakeSettingsCycle.name]: fakeSettingsCycle, [fakeGroupsCycle.name]: fakeGroupsCycle, [fakePoolsCycle.name]: fakePoolsCycle },
    client: () => (client = fakeClient(opts.routes ?? {})),
    ...(opts.fetch ? { forgeFetch: opts.fetch } : {}),
    remoteUrl: () => opts.remote,
  });
  const code = await runCli(["reconcile", ...argv], {
    version: "0.0.0",
    commands: { reconcile: command },
    stdout: { write: (t: string) => out.push(t) },
    stderr: { write: (t: string) => err.push(t) },
    env: { AZDO_TOKEN, ...opts.env },
    cwd: DIR,
  });
  const stdout = out.join("");
  const stderr = err.join("");
  expect(stdout + stderr).not.toContain(AZDO_TOKEN);
  expect(stdout + stderr).not.toContain(FORGE_TOKEN);
  return { code, stdout, stderr, client };
}

const drifting = { [SETTINGS]: { enforceJobAuthScope: false }, [GROUPS]: [] };
const matching = { [SETTINGS]: { enforceJobAuthScope: true }, [GROUPS]: [] };

describe("reconcile --drift-issue", () => {
  test.each(FORGES)("$kind: a dry run with drift opens one issue, the next updates nothing, a clean run closes it", async ({ kind, host, repo, env }) => {
    const fake = fakeForge(kind, host, repo);
    const argv = [...CONNECT, "--drift-issue"];

    const first = await reconcile(argv, { env, routes: drifting, fetch: fake.fetch });
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toContain("Drift issue: opened #1");
    expect(first.client!.writes()).toEqual([]);
    expect(fake.issues[0].body).toContain("`project/acme/Platform` | drifted");
    expect(fake.issues[0].body).not.toContain(AZDO_TOKEN);

    const second = await reconcile(argv, { env, routes: drifting, fetch: fake.fetch });
    expect(second.stdout).toContain("Drift issue: unchanged #1");
    expect(fake.issues).toHaveLength(1);

    const third = await reconcile(argv, { env, routes: matching, fetch: fake.fetch });
    expect(third.code, third.stderr).toBe(0);
    expect(third.stdout).toContain("Drift issue: closed #1");
    expect(fake.issues[0].open).toBe(false);
  });

  test("--drift-issue-repo names the repository when the environment does not", async () => {
    const fake = fakeForge("github", "github.com", "acme/elsewhere");
    const r = await reconcile([...CONNECT, "--drift-issue", "--drift-issue-repo", "acme/elsewhere"], {
      env: { GITHUB_TOKEN: FORGE_TOKEN },
      remote: "git@github.com:acme/governance.git",
      routes: drifting,
      fetch: fake.fetch,
    });
    expect(r.code, r.stderr).toBe(0);
    expect(fake.issues).toHaveLength(1);
  });

  test("on Azure Repos it exits 2, says a drift work item is not supported, and sends nothing", async () => {
    for (const where of [{ env: { BUILD_REPOSITORY_PROVIDER: "TfsGit" } } as { env: Record<string, string>; remote?: string }, { env: {}, remote: "https://acme@dev.azure.com/acme/Platform/_git/governance" }]) {
      let forgeCalls = 0;
      const r = await reconcile([...CONNECT, "--drift-issue"], {
        ...where,
        routes: drifting,
        fetch: async () => {
          forgeCalls++;
          return { ok: true, status: 200, text: async () => "[]" };
        },
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("a drift work item on Azure DevOps is not supported");
      expect(r.stderr).toContain(AZURE_REPOS_REFUSAL);
      expect(r.stdout).toBe("");
      expect(r.client).toBeUndefined();
      expect(forgeCalls).toBe(0);
    }
  });

  test("exits 2 with --mode apply and with --cycles, before anything is sent", async () => {
    const apply = await reconcile([...CONNECT, "--drift-issue", "--mode", "apply"], { env: { GITHUB_TOKEN: FORGE_TOKEN }, remote: "https://github.com/a/b" });
    expect(apply.code).toBe(2);
    expect(apply.stderr).toContain("--drift-issue tracks the drift a dry run finds; it cannot be combined with --mode apply");
    const cycles = await reconcile([...CONNECT, "--drift-issue", "--cycles", "fake-settings"], { env: { GITHUB_TOKEN: FORGE_TOKEN }, remote: "https://github.com/a/b" });
    expect(cycles.code).toBe(2);
    expect(cycles.stderr).toContain("--drift-issue tracks the whole policy's drift; it cannot be combined with --cycles");
    expect(apply.client).toBeUndefined();
    expect(cycles.client).toBeUndefined();
  });

  test("exits 2 for the issue flags without --drift-issue, a bad repository and a missing forge token", () => {
    expect(() => parseReconcileArgs(["--drift-issue-repo", "a/b"])).toThrow("give it with --drift-issue");
    expect(() => parseReconcileArgs(["--drift-issue", "--drift-issue-repo", "nope"])).toThrow("must be owner/name");
  });

  test("exits 2 with no forge token, naming the variables and not the Azure DevOps token", async () => {
    const r = await reconcile([...CONNECT, "--drift-issue"], { remote: "https://github.com/acme/gov", routes: drifting });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("GITHUB_TOKEN");
    expect(r.stderr).toContain("not the Azure DevOps token");
  });

  test("exits 3 when the forge refuses the issue", async () => {
    const r = await reconcile([...CONNECT, "--drift-issue"], {
      env: FORGES[0].env,
      routes: drifting,
      fetch: async () => ({ ok: false, status: 403, text: async () => '{"message":"forbidden"}' }),
    });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("keeping the drift issue failed");
  });
});
