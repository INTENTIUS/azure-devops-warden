/**
 * The check on `serviceConnections` that the JSON Schema cannot state: a
 * policy never holds a credential. An authorization parameter whose name reads
 * as one, or that `secretParameters` lists, is refused at load with exit 2,
 * and the message names the environment variable a create reads it from. The
 * value is never printed.
 */

import { seg } from "../reconcile/origin.js";
import type { PolicyIssue } from "./errors.js";

/** An authorization parameter whose name reads as a credential. */
export const CREDENTIAL_PARAMETER = /(key|password|secret|token|certificate)$/i;

/** The environment variable a secret parameter of a create is read from. */
export function secretEnvName(connection: string, parameter: string, several: boolean): string {
  const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `AZDO_SECRET_${norm(connection)}${several ? `_${norm(parameter)}` : ""}`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** The credentials typed into a service connection's `authorization.parameters`, or none. */
export function connectionCredentialIssues(policy: unknown): PolicyIssue[] {
  const out: PolicyIssue[] = [];
  const orgs = isObj(policy) && isObj(policy.orgs) ? policy.orgs : {};
  for (const [org, o] of Object.entries(orgs)) {
    const projects = isObj(o) && isObj(o.projects) ? o.projects : {};
    for (const [project, p] of Object.entries(projects)) {
      const connections = isObj(p) && isObj(p.serviceConnections) ? p.serviceConnections : {};
      for (const [name, c] of Object.entries(connections)) {
        if (!isObj(c)) continue;
        const parameters = isObj(c.authorization) && isObj(c.authorization.parameters) ? c.authorization.parameters : {};
        const listed = Array.isArray(c.secretParameters) ? c.secretParameters.filter((x): x is string => typeof x === "string") : [];
        const listedLower = new Set(listed.map((x) => x.toLowerCase()));
        const typed = Object.keys(parameters).filter((k) => CREDENTIAL_PARAMETER.test(k) || listedLower.has(k.toLowerCase()));
        if (typed.length === 0) continue;
        const secrets = new Set([...listedLower, ...typed.map((k) => k.toLowerCase())]);
        for (const k of typed) {
          const path = ["orgs", org, "projects", project, "serviceConnections", name, "authorization", "parameters", k].map(seg).join("").replace(/^\./, "");
          out.push({
            path,
            message: `is a credential, and a policy never holds one: list it in secretParameters and set ${secretEnvName(name, k, secrets.size > 1)} when the connection is created`,
          });
        }
      }
    }
  }
  return out;
}
