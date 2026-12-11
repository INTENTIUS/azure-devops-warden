/**
 * The organization's repository list in the format
 * `chant workspace check --forge-repos <file>` reads (chant#3168).
 *
 * chant never asks the forge itself. An org workspace (`scope: "org"`) holds
 * one `repo` member per repository, and chant compares those members with
 * this list: a repository the forge lists that no member names is WSP014, a
 * member naming one the forge no longer lists is WSP015. Disabled
 * repositories are listed with `archived: true`; chant does not ask for them
 * to be declared, and a member naming one is not a drop.
 *
 * The output shape is shared by the wardens; only the `forge` value differs.
 * The command that writes it is `src/cli/repos.ts`.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import { projectPath, type AzureDevOpsClient } from "./auth/client.js";

/** The `forge` value this warden writes. */
export const FORGE = "azure-devops";

/** One repository, as `--forge-repos` reads it. `archived` is present only when true. */
export interface ForgeRepoEntry {
  url: string;
  archived?: true;
}

/** The document `repos` writes. */
export interface ForgeRepoListFile {
  forge: typeof FORGE;
  org: string;
  repos: ForgeRepoEntry[];
}

/** The fields of the Git repository object the list reads. */
export interface GitRepo {
  name: string;
  remoteUrl?: string;
  isDisabled?: boolean;
}

/** A project does not exist, or is not one the identity can read. The CLI exits 2. */
export class UnknownProjectError extends Error {
  constructor(readonly unknown: string[], readonly known: string[]) {
    super(`unknown project${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} (the identity can read ${known.length > 0 ? known.join(", ") : "no projects"})`);
    this.name = "UnknownProjectError";
  }
}

/** The names of every project the identity can read, paged by `$top` and `$skip`. */
export async function listProjectNames(client: AzureDevOpsClient, budget: RateBudget): Promise<string[]> {
  const projects = await client.list<{ name: string }>("projects", "_apis/projects", budget);
  return projects.map((p) => p.name);
}

/**
 * The projects to list: all of them, or the ones `requested` names, matched
 * without regard to case and written with the name the organization uses.
 * Throws `UnknownProjectError` for a name the identity cannot read.
 */
export function pickProjects(all: string[], requested: string[] | undefined): string[] {
  if (requested === undefined) return all;
  const byLower = new Map(all.map((n) => [n.toLowerCase(), n]));
  const unknown = requested.filter((r) => !byLower.has(r.toLowerCase()));
  if (unknown.length > 0) throw new UnknownProjectError(unknown, all);
  return [...new Set(requested.map((r) => byLower.get(r.toLowerCase())!))];
}

/**
 * Every repository of one project, disabled ones included. The reference
 * documents no paging for this list, so it is one GET. A project the
 * identity cannot read is an error here, never an empty list: it would
 * otherwise read as a project with no repositories, and chant would report
 * every member dropped.
 */
export async function listProjectRepos(client: AzureDevOpsClient, budget: RateBudget, project: string): Promise<GitRepo[]> {
  const repos = await client.list<GitRepo>("repositories", projectPath(project, "_apis/git/repositories"), budget);
  if (!Array.isArray(repos)) throw new Error(`GET ${project}/_apis/git/repositories did not return a list`);
  return repos;
}

/**
 * The repository's HTTPS URL: the API's `remoteUrl` with any user part
 * removed. The reference documents `remoteUrl` as a plain string and its
 * samples show `https://dev.azure.com/{org}/{project}/_git/{repo}` with no
 * `{org}@`; the user part is dropped anyway, because a declaration that
 * carries one is read the same and a list should not hold one.
 *
 * The reference's samples also show `https://dev.azure.com/{org}/_git/{repo}`
 * for a repository named like its project, with the project segment left out.
 * That form is written with the project in place, the one URL chant keys on.
 * When the API omits `remoteUrl`, the URL is built from the organization,
 * project and repository names.
 */
export function repoUrl(repo: GitRepo, organization: string, project: string): string {
  const built = `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo.name)}`;
  if (!repo.remoteUrl) return built;
  let u: URL;
  try {
    u = new URL(repo.remoteUrl);
  } catch {
    return built;
  }
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  const segs = u.pathname.split("/").filter((s) => s !== "");
  if (segs.length === 3 && segs[1] === "_git") segs.splice(1, 0, encodeURIComponent(project));
  u.pathname = `/${segs.join("/")}`;
  return u.toString();
}

/**
 * The `--forge-repos` document for the organization, sorted by URL so a
 * re-run with no change writes the same bytes. `projects` narrows it; absent
 * lists every project the identity can read. Throws `UnknownProjectError`.
 */
export async function forgeRepoList(client: AzureDevOpsClient, budget: RateBudget, projects?: string[]): Promise<ForgeRepoListFile> {
  const organization = client.organization;
  const names = pickProjects(await listProjectNames(client, budget), projects);
  const entries: ForgeRepoEntry[] = [];
  for (const project of names) {
    for (const r of await listProjectRepos(client, budget, project)) {
      entries.push({ url: repoUrl(r, organization, project), ...(r.isDisabled === true ? { archived: true as const } : {}) });
    }
  }
  entries.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  return { forge: FORGE, org: organization, repos: entries };
}
