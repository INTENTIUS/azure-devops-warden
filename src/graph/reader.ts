/**
 * The graph reader for a forge-governance member: the governance policy as
 * graph IR. It reads the loaded policy and nothing else, so it makes no Azure
 * DevOps call and writes nothing, and it draws the policy as declared.
 *
 * Node ids carry the organization and the project, because two projects may
 * each hold a repository of the same name:
 *
 *   org/{org}                                   Org
 *   project/{org}/{project}                     Project
 *   repo/{org}/{project}/{repo}                 Repo
 *   policy/{org}/{project}/{repo or *}/{key}    BranchPolicy, RepoPolicy
 *   connection/{org}/{project}/{name}           ServiceConnection
 *   environment/{org}/{project}/{name}          Environment
 *
 * An edge runs from a project to its organization, from a repository to its
 * project, from a policy to its repository (or its project when it applies to
 * every repository) and from a connection or environment to the project that
 * declares it, and from a connection to each project in its `sharedWith`. A
 * policy's key is the one `config/policy-key.ts` defines, which the cycles and
 * the plan part use too: its type and scope, with the discriminators only when
 * several entries of one list share those. A section the reader does not know
 * is ignored.
 */

import { branchPolicyKeys, repoPolicyKeys } from "../config/policy-key.js";
import { connectionNodeId, environmentNodeId, orgNodeId, policyNodeId, projectNodeId, repoNodeId } from "./ids.js";

type Obj = Record<string, unknown>;

export interface IRNode {
  id: string;
  kind: string;
  lexicon: string;
  attrs: Record<string, unknown>;
  sourceLoc?: { file: string };
}
export interface IREdge {
  from: string;
  to: string;
  kind: "ref";
  viaAttr?: string;
}
export interface GraphIR {
  nodes: IRNode[];
  edges: IREdge[];
  groups: { byLexicon: Record<string, string[]>; byStack: Record<string, string[]> };
}

const LEXICON = "azure-devops-warden";

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const entries = (v: unknown): [string, Obj][] => (isObj(v) ? Object.entries(v).map(([k, x]): [string, Obj] => [k, isObj(x) ? x : {}]) : []);

/** The attributes of `from` that are set, so a node carries what the policy states and no more. */
function pick(from: Obj, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (from[k] !== undefined) out[k] = from[k];
  return out;
}

export function readGovernance(doc: unknown, file?: string): GraphIR {
  const nodes: IRNode[] = [];
  const edges: IREdge[] = [];
  const byStack: Record<string, string[]> = {};
  const sourceLoc = file ? { sourceLoc: { file } } : {};

  for (const [orgName, org] of entries(isObj(doc) ? doc.orgs : undefined)) {
    const stack: string[] = (byStack[orgName] = []);
    const add = (id: string, kind: string, attrs: Record<string, unknown>) => {
      if (nodes.some((n) => n.id === id)) return;
      nodes.push({ id, kind, lexicon: LEXICON, attrs, ...sourceLoc });
      stack.push(id);
    };
    const orgId = orgNodeId(orgName);
    add(orgId, "Org", { name: orgName, ...(Array.isArray(org.owned) ? { owned: org.owned } : {}) });

    const shares: Array<{ from: string; project: string }> = [];
    for (const [projectName, project] of entries(org.projects)) {
      const projectId = projectNodeId(orgName, projectName);
      add(projectId, "Project", { name: projectName, org: orgName, ...pick(project, ["previously"]) });
      edges.push({ from: projectId, to: orgId, kind: "ref", viaAttr: "org" });

      const policies = (list: unknown, repoSegment: string, target: string, section: "branchPolicies" | "repoPolicies") => {
        const items = objs(list);
        const keys = section === "branchPolicies" ? branchPolicyKeys(items) : repoPolicyKeys(items);
        items.forEach((p, i) => {
          const key = keys[i];
          const id = policyNodeId(orgName, projectName, repoSegment === "*" ? undefined : repoSegment, key);
          const attrs = section === "branchPolicies" ? ["type", "refName", "matchKind", "pipeline", "isBlocking", "isEnabled"] : ["type", "isBlocking", "isEnabled"];
          add(id, section === "branchPolicies" ? "BranchPolicy" : "RepoPolicy", { key, project: projectName, org: orgName, ...pick(p, attrs) });
          edges.push({ from: id, to: target, kind: "ref", viaAttr: section });
        });
      };
      policies(project.branchPolicies, "*", projectId, "branchPolicies");
      policies(project.repoPolicies, "*", projectId, "repoPolicies");

      for (const [repoName, repo] of entries(project.repos)) {
        const repoId = repoNodeId(orgName, projectName, repoName);
        add(repoId, "Repo", { name: repoName, project: projectName, org: orgName, ...pick(repo, ["previously", "defaultBranch"]) });
        edges.push({ from: repoId, to: projectId, kind: "ref", viaAttr: "project" });
        policies(repo.branchPolicies, repoName, repoId, "branchPolicies");
        policies(repo.repoPolicies, repoName, repoId, "repoPolicies");
      }

      for (const [name, conn] of entries(project.serviceConnections)) {
        const id = connectionNodeId(orgName, projectName, name);
        add(id, "ServiceConnection", { name, project: projectName, org: orgName, ...pick(conn, ["type"]) });
        edges.push({ from: id, to: projectId, kind: "ref", viaAttr: "serviceConnections" });
        const shared = Array.isArray(conn.sharedWith) ? conn.sharedWith.filter((n): n is string => typeof n === "string" && n.toLowerCase() !== projectName.toLowerCase()) : [];
        for (const other of shared) shares.push({ from: id, project: other });
      }

      for (const [name, env] of entries(project.environments)) {
        const id = environmentNodeId(orgName, projectName, name);
        add(id, "Environment", { name, project: projectName, org: orgName, ...pick(env, ["description"]) });
        edges.push({ from: id, to: projectId, kind: "ref", viaAttr: "environments" });
      }
    }

    // A connection shared into another project has an edge to it. A project the policy does not declare gets a node here, after the declared ones.
    for (const { from, project } of shares) {
      const to = projectNodeId(orgName, project);
      add(to, "Project", { name: project, org: orgName });
      edges.push({ from, to, kind: "ref", viaAttr: "sharedWith" });
    }
  }

  const ids = nodes.map((n) => n.id);
  return { nodes, edges, groups: { byLexicon: { [LEXICON]: ids }, byStack } };
}
