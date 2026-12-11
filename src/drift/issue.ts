/**
 * `reconcile --drift-issue`: one forge issue tracking the governance drift a
 * dry run finds (INTENTIUS/chant#5612).
 *
 * chant's `keepDriftIssue` (`@intentius/chant/drift-issue`) does the work: it
 * opens the issue when the run finds drift, updates it when the drift changes,
 * leaves it alone when the drift is the same or the read was incomplete, and
 * closes it when the organization matches the policy again. The records are
 * the drift reader's (`./reader.ts`), so the issue and `chant workspace drift`
 * report the same thing, and the body names drifted nodes by graph node id and
 * holds no secret value.
 *
 * Azure DevOps has work items and no issues, and chant's `ForgeKind` is
 * `github | gitlab | forgejo`. The issue therefore lives in the repository the
 * policy lives in, when that repository is on one of those three. When it is
 * on Azure Repos, {@link policyRepository} says so and the command refuses.
 * The token that writes the issue is the forge's own, never the Azure DevOps
 * token.
 */

import { keepDriftIssue, type DriftIssueResult, type DriftIssueWords } from "@intentius/chant/drift-issue";
import type { DriftRecord } from "@intentius/chant/drift-record";
import {
  detectForge,
  FORGE_TOKEN_ORDER,
  forgeClient,
  forgeTargetFromEnv,
  type ForgeFetch,
  type ForgeKind,
  type ForgeTarget,
  type PrForge,
} from "@intentius/chant/pr-forge";
import { repoKey } from "@intentius/chant/workspace/graph-cli";

/** The product name on the marker and the fingerprint. */
export const DRIFT_ISSUE_PRODUCT = "azure-devops-warden";

/** The message of the exit-2 refusal on Azure Repos. */
export const AZURE_REPOS_REFUSAL =
  "--drift-issue is not supported when the policy's repository is on Azure Repos: a drift work item on Azure DevOps is not supported, only an issue on GitHub, GitLab or Forgejo. Nothing was run.";

type Env = Readonly<Record<string, string | undefined>>;

const pick = (env: Env, ...names: string[]): string | undefined =>
  names.map((n) => env[n]?.trim()).find((v): v is string => v !== undefined && v !== "");

export const FORGE_KIND_NAMES: readonly ForgeKind[] = ["github", "gitlab", "forgejo"];

/** A repository named on the command line: no whitespace, at least `owner/name` unless it is a GitLab numeric id. */
export const isRepoName = (v: string): boolean => /^\d+$/.test(v) || /^[^/\s]+(\/[^/\s]+)+$/.test(v);

/** Whether a host is one Azure Repos serves: `dev.azure.com`, `ssh.dev.azure.com`, `<org>.visualstudio.com`, `vs-ssh.visualstudio.com`. */
export function isAzureReposHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "dev.azure.com" || h === "ssh.dev.azure.com" || h === "visualstudio.com" || h.endsWith(".visualstudio.com");
}

/** The host and path of a repository URL in any of the forms `git remote` and the pipeline give, through chant's `repoKey`. */
export function splitRepoUrl(url: string): { host: string; path: string } | undefined {
  const key = repoKey(url);
  const slash = key.indexOf("/");
  if (slash <= 0) return undefined;
  return { host: key.slice(0, slash).replace(/:\d+$/, ""), path: key.slice(slash + 1) };
}

/** The forge a well-known host belongs to. Other hosts need `--drift-issue-forge`. */
function kindOfHost(host: string): ForgeKind | undefined {
  if (host === "github.com") return "github";
  if (host === "gitlab.com") return "gitlab";
  if (host === "codeberg.org") return "forgejo";
  return undefined;
}

/** The pipeline's own page, when it says it. */
export function azurePipelineRunUrl(env: Env): string | undefined {
  const collection = pick(env, "SYSTEM_COLLECTIONURI")?.replace(/\/+$/, "");
  const project = pick(env, "SYSTEM_TEAMPROJECT");
  const build = pick(env, "BUILD_BUILDID");
  return collection && project && build ? `${collection}/${encodeURIComponent(project)}/_build/results?buildId=${build}` : undefined;
}

export interface PolicyRepositoryInput {
  /** `--drift-issue-repo`. */
  repo?: string;
  /** `--drift-issue-forge`. */
  forge?: string;
  /** `--drift-issue-token-env`. */
  tokenEnv?: string;
  env: Env;
  /** The URL of the working directory's `origin` remote, when it has one. */
  remoteUrl?: string;
}

export type PolicyRepository =
  | { kind: "azure-repos"; why: string }
  | { kind: "forge"; target: ForgeTarget }
  | { kind: "error"; message: string };

/**
 * Where the policy's repository is. Azure Repos wins over everything: the
 * Azure Pipelines variables `BUILD_REPOSITORY_PROVIDER` (`TfsGit` or
 * `TfsVersionControl`) and `BUILD_REPOSITORY_URI`, or the `origin` remote on
 * an Azure DevOps host, say so, and a flag does not override them. Otherwise
 * a GitHub Actions, GitLab CI or Forgejo Actions job names its own forge
 * (through chant's `forgeTargetFromEnv`), an Azure Pipelines job on a GitHub
 * or external Git repository gives its URI, and any other run reads the
 * remote.
 */
export function policyRepository(input: PolicyRepositoryInput): PolicyRepository {
  const { env } = input;
  const provider = pick(env, "BUILD_REPOSITORY_PROVIDER");
  const uri = pick(env, "BUILD_REPOSITORY_URI");
  const uriParts = uri ? splitRepoUrl(uri) : undefined;
  const remoteParts = input.remoteUrl ? splitRepoUrl(input.remoteUrl) : undefined;

  if (provider === "TfsGit" || provider === "TfsVersionControl") {
    return { kind: "azure-repos", why: `BUILD_REPOSITORY_PROVIDER is ${provider}` };
  }
  if (uriParts && isAzureReposHost(uriParts.host)) return { kind: "azure-repos", why: `BUILD_REPOSITORY_URI is on ${uriParts.host}` };
  if (remoteParts && isAzureReposHost(remoteParts.host)) return { kind: "azure-repos", why: `the origin remote is on ${remoteParts.host}` };

  if (input.forge !== undefined && !FORGE_KIND_NAMES.includes(input.forge as ForgeKind)) {
    return { kind: "error", message: `--drift-issue-forge must be github, gitlab or forgejo, not '${input.forge}'` };
  }
  const forced = input.forge as ForgeKind | undefined;
  const tokenOpt = input.tokenEnv !== undefined ? { tokenEnv: input.tokenEnv } : {};

  const ci = detectForge(env);
  if (ci !== undefined && (forced === undefined || forced === ci)) {
    try {
      const target = forgeTargetFromEnv(env, { kind: ci, ...tokenOpt });
      return { kind: "forge", target: input.repo !== undefined ? { ...target, repo: input.repo } : target };
    } catch (err) {
      return { kind: "error", message: `--drift-issue: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // Azure Pipelines on a GitHub or external Git repository, then the remote.
  let host: string | undefined;
  let path: string | undefined;
  if (uriParts) ({ host, path } = uriParts);
  else if (provider === "GitHub" && pick(env, "BUILD_REPOSITORY_NAME")) ({ host, path } = { host: "github.com", path: pick(env, "BUILD_REPOSITORY_NAME")! });
  else if (remoteParts) ({ host, path } = remoteParts);
  if (host === undefined || path === undefined) {
    return {
      kind: "error",
      message:
        "--drift-issue needs to know where the policy's repository is: run in a GitHub Actions, GitLab CI, Forgejo Actions or Azure Pipelines job, or in a git checkout with an origin remote",
    };
  }

  const kind = forced ?? kindOfHost(host);
  if (kind === undefined) {
    return { kind: "error", message: `--drift-issue cannot tell which forge ${host} is: give --drift-issue-forge github, gitlab or forgejo` };
  }
  const repo = input.repo ?? (kind === "gitlab" ? path : path.split("/").slice(0, 2).join("/"));
  if (!isRepoName(repo)) return { kind: "error", message: `the drift issue repository must be owner/name, got: ${repo}` };

  const token = input.tokenEnv !== undefined ? pick(env, input.tokenEnv) : pick(env, ...FORGE_TOKEN_ORDER[kind]);
  if (token === undefined) {
    const names = input.tokenEnv !== undefined ? input.tokenEnv : FORGE_TOKEN_ORDER[kind].join(", ");
    return { kind: "error", message: `--drift-issue needs a ${kind} token to write the issue (not the Azure DevOps token): set ${names}, or name a variable with --drift-issue-token-env` };
  }
  const origin = `https://${host}`;
  const apiBase = kind === "github" ? (host === "github.com" ? "https://api.github.com" : `${origin}/api/v3`) : kind === "gitlab" ? `${origin}/api/v4` : `${origin}/api/v1`;
  const runUrl = azurePipelineRunUrl(env);
  return {
    kind: "forge",
    target: {
      kind,
      apiBase,
      repo,
      host,
      origin,
      token,
      tokenSource: input.tokenEnv ?? FORGE_TOKEN_ORDER[kind].find((n) => pick(env, n) !== undefined)!,
      ...(kind === "gitlab" ? { tokenHeader: "PRIVATE-TOKEN" as const } : {}),
      ...(runUrl ? { runUrl } : {}),
    },
  };
}

/** What the issue is for: the Azure DevOps organization the run governs, `dev.azure.com/acme`. Keys the marker. */
export function driftIssueEnvironment(organization: string): string {
  return `dev.azure.com/${organization.toLowerCase()}`;
}

/** azure-devops-warden's words for its drift issue. */
export const DRIFT_ISSUE_WORDS: DriftIssueWords = {
  product: DRIFT_ISSUE_PRODUCT,
  title: (facts) => `Governance drift on ${facts.environment}`,
  values: { before: "declared", after: "live" },
  advice: () =>
    "Run `azure-devops-warden reconcile --mode apply` to bring the organization back to the policy, or change the policy to match. This issue closes on the first dry run that finds no drift.",
};

/** chant's client for the target, with the forge's own token. */
export function driftIssueForge(target: ForgeTarget, fetch?: ForgeFetch): PrForge {
  return forgeClient(target, fetch);
}

export interface KeepGovernanceDriftIssueInput {
  environment: string;
  records: readonly DriftRecord[];
  runUrl?: string;
  observedAt?: string;
}

/** Bring the environment's one drift issue in line with the run. Throws what the forge throws. */
export function keepGovernanceDriftIssue(forge: Pick<PrForge, "trackIssue">, input: KeepGovernanceDriftIssueInput): Promise<DriftIssueResult> {
  return keepDriftIssue(forge, {
    words: DRIFT_ISSUE_WORDS,
    environment: input.environment,
    records: input.records,
    ...(input.runUrl ? { runUrl: input.runUrl } : {}),
    ...(input.observedAt ? { observedAt: input.observedAt } : {}),
  });
}

/** One line for the job log: `Drift issue: opened #4 <url>`. */
export function describeDriftIssue(r: DriftIssueResult): string {
  return [`Drift issue: ${r.action}`, r.number !== undefined ? `#${r.number}` : "", r.url ?? "", r.why ? `(${r.why})` : ""].filter(Boolean).join(" ");
}
