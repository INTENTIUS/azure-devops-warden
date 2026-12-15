/**
 * The `service-connections` cycle: the service connections (service endpoints)
 * the policy declares in a project.
 *
 *   GET    {project}/_apis/serviceendpoint/endpoints        read, failed connections included
 *   POST   _apis/serviceendpoint/endpoints                  create; the body names the projects it is shared into
 *   PUT    _apis/serviceendpoint/endpoints/{id}             update the settings
 *   PATCH  _apis/serviceendpoint/endpoints/{id}             share into more projects (body: project references)
 *   DELETE _apis/serviceendpoint/endpoints/{id}?projectIds= remove the connection from the listed projects
 *
 * Only the list is project-scoped in the reference; the writes address the
 * organization and the connection's id.
 *
 * The service keeps the description on each entry of
 * `serviceEndpointProjectReferences` and ignores the top-level `description`
 * of a write, so every write puts the description on each reference it sends.
 * The project-scoped list reports the description of that project's reference.
 *
 * The API never returns a secret: a secret parameter comes back as null. The
 * cycle therefore never diffs a field the API returns as null, never sends a
 * secret in an update, and reads a secret only for a create, from the
 * environment. A connection that uses workload identity federation holds no
 * secret and is written whole, except for the issuer and subject of its
 * federated credential, which the service assigns and the cycle never sends
 * from the policy.
 *
 * A delete passes `projectIds` and never `deep`, so the service principal in
 * Microsoft Entra is not removed. Removing a connection from its last project
 * deletes it, so a connection the policy does not name is deleted only when
 * the organization owns `service-connection`.
 */

import type { ChangeSetEntry, FieldChange } from "@intentius/chant/reconcile";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { withoutSecrets } from "../auth/secret.js";
import { CREDENTIAL_PARAMETER, secretEnvName } from "../config/connection-check.js";
import type { ServiceConnectionConfig } from "../config/types.js";
import { isNotFound, deepEqual, defineCycle, diffNamed, policyFieldPath, projectApi } from "./_shared.js";
import { listServiceEndpoints, type ApiProjectReference, type ApiServiceEndpoint } from "./_connections.js";

export { serviceConnectionId, serviceConnectionIds } from "./_connections.js";
export { secretEnvName } from "../config/connection-check.js";

/** The authorization scheme that holds no secret. */
export const FEDERATION_SCHEME = "WorkloadIdentityFederation";

/** The host of the issuer that retires, and the date it does. */
const RETIRING_ISSUER_HOST = "vstoken.dev.azure.com";
const RETIRING_ISSUER_DATE = "2027-07-01";

const ENDPOINTS = "_apis/serviceendpoint/endpoints";

/**
 * The authorization parameters the service assigns to a federated connection
 * and returns on a read: the issuer, its type and the subject of the federated
 * credential. They change when the service moves a connection to the Entra
 * issuer, so the cycle never compares or sends them, and `dump` leaves them out.
 */
const SERVICE_ASSIGNED_PARAMETERS = ["workloadIdentityFederationIssuer", "workloadIdentityFederationIssuerType", "workloadIdentityFederationSubject"];
const isServiceAssigned = (parameter: string): boolean => SERVICE_ASSIGNED_PARAMETERS.some((p) => lower(p) === lower(parameter));

/** A connection as the cycle compares it. Ids ride along for the writes and are never compared. */
export interface LiveConnection {
  id: string;
  name: string;
  type?: string | null;
  url?: string | null;
  description?: string | null;
  scheme?: string | null;
  /** The authorization parameters as returned: a secret is null. */
  parameters: Record<string, string | null>;
  data: Record<string, string | null>;
  owner?: string;
  isReady?: boolean;
  operationStatus?: unknown;
  /** Every project reference, with ids, as the API returned them. */
  refs: ApiProjectReference[];
  /** The projects other than the scope's that the connection is shared into. */
  sharedWith: Array<{ id: string; name: string }>;
}

type Desired = ServiceConnectionConfig;

const lower = (s: string): string => s.toLowerCase();

const isFederated = (scheme: string | null | undefined): boolean => scheme !== undefined && scheme !== null && lower(scheme) === lower(FEDERATION_SCHEME);

/** The secret parameters a create needs and the variables that carry them. */
function secretVariables(name: string, d: Desired): Array<{ parameter: string; variable: string }> {
  const params = [...new Set(d.secretParameters ?? [])];
  return params.map((parameter) => ({ parameter, variable: secretEnvName(name, parameter, params.length > 1) }));
}

/** A project reference with `description` on it; one the connection has none for is sent without it. */
function withDescription(ref: ApiProjectReference, description: string | null | undefined): ApiProjectReference {
  const out = { ...ref };
  if (typeof description === "string") out.description = description;
  else delete out.description;
  return out;
}

/** The projects named in `sharedWith`, once each, without the scope's own project. */
function sharedNames(d: Desired, own: string[]): string[] {
  const skip = new Set(own.map(lower));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of d.sharedWith ?? []) {
    if (skip.has(lower(n)) || seen.has(lower(n))) continue;
    seen.add(lower(n));
    out.push(n);
  }
  return out;
}

function operationText(status: unknown): string {
  if (status === undefined || status === null) return "none reported";
  if (typeof status === "object") {
    const o = status as { state?: unknown; statusMessage?: unknown };
    const parts = [o.state, o.statusMessage].filter((x): x is string => typeof x === "string" && x !== "");
    if (parts.length > 0) return parts.join(": ");
  }
  const text = typeof status === "string" ? status : JSON.stringify(status);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

function issuerHost(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * The subject a rename to `name` gives a federated connection on the Azure
 * DevOps issuer, whose subject is `sc://<organization>/<project>/<connection>`,
 * or undefined when the rename leaves the subject as it is. The Entra issuer's
 * subject carries the connection's id and does not change. A connection whose
 * identity Azure DevOps created (`data.creationMode` Automatic) has its
 * federated credential kept in step by the service.
 */
function renamedSubject(l: LiveConnection, name: string): string | undefined {
  if (l.name === name || !isFederated(l.scheme)) return undefined;
  const subject = l.parameters.workloadIdentityFederationSubject;
  if (typeof subject !== "string" || !lower(subject).startsWith("sc://")) return undefined;
  if (lower(l.data.creationMode ?? "") === "automatic") return undefined;
  const tail = `/${l.name}`;
  if (!lower(subject).endsWith(lower(tail))) return undefined;
  return `${subject.slice(0, subject.length - tail.length)}/${name}`;
}

/**
 * The declared fields that differ from the live connection. A field the API
 * returns as null is skipped, and so is a declared secret parameter. A
 * parameter the live connection does not carry at all is skipped too, since a
 * secret may be left out rather than nulled.
 */
function compareFields(d: Desired, l: LiveConnection, own: string[]): FieldChange[] {
  const out: FieldChange[] = [];
  const add = (field: string, after: unknown, before: unknown): void => {
    if (after === undefined || before === null) return;
    if (!deepEqual(after, before)) out.push({ field, before, after });
  };
  add("type", d.type, l.type);
  add("url", d.url, l.url);
  add("description", d.description, l.description);
  add("authorization.scheme", d.authorization?.scheme, l.scheme);
  const secret = new Set((d.secretParameters ?? []).map(lower));
  for (const [k, v] of Object.entries(d.authorization?.parameters ?? {})) {
    if (secret.has(lower(k)) || isServiceAssigned(k) || !(k in l.parameters) || l.parameters[k] === null) continue;
    add(`authorization.parameters.${k}`, v, l.parameters[k]);
  }
  for (const [k, v] of Object.entries(d.data ?? {})) add(`data.${k}`, v, l.data[k] === undefined ? undefined : l.data[k]);
  if (d.sharedWith !== undefined) {
    const want = sharedNames(d, own);
    const have = l.sharedWith.map((p) => p.name);
    const wantSet = new Set(want.map(lower));
    const haveSet = new Set(have.map(lower));
    if (want.length !== have.length || [...wantSet].some((n) => !haveSet.has(n))) {
      out.push({ field: "sharedWith", before: [...have].sort(), after: [...want].sort() });
    }
  }
  return out;
}

export const serviceConnectionsCycle = defineCycle({
  name: "service-connections",
  verb: "identity-assignment",
  scopeKind: "project",
  ownedTypes: ["service-connection"],
  buildDesired(scope) {
    return scope.config.serviceConnections as Record<string, Desired> | undefined;
  },

  async fetchLive({ client, scope, budget }): Promise<Map<string, LiveConnection>> {
    let endpoints: ApiServiceEndpoint[];
    try {
      endpoints = await listServiceEndpoints(client, scope.project, budget);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // As the `repos` cycle: before a rename the project is still under its former
      // name, and before a create it is not there yet.
      if (scope.previously !== undefined) {
        try {
          endpoints = await listServiceEndpoints(client, scope.previously, budget);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          endpoints = [];
        }
      } else if (scope.config.create === true) {
        endpoints = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", ENDPOINTS);
      }
    }
    const own = new Set([scope.project, scope.previously].filter((n): n is string => n !== undefined).map(lower));
    return new Map(
      endpoints.map((e): [string, LiveConnection] => {
        const refs = e.serviceEndpointProjectReferences ?? [];
        return [
          e.name,
          {
            id: e.id,
            name: e.name,
            type: e.type,
            url: e.url,
            description: e.description,
            scheme: e.authorization?.scheme,
            parameters: { ...(e.authorization?.parameters ?? {}) },
            data: { ...(e.data ?? {}) },
            owner: e.owner,
            isReady: e.isReady,
            operationStatus: e.operationStatus,
            refs,
            sharedWith: refs
              .filter((r) => !own.has(lower(r.projectReference.name ?? "")))
              .map((r) => ({ id: r.projectReference.id, name: r.projectReference.name ?? r.projectReference.id })),
          },
        ];
      }),
    );
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const own = [ctx.scope.project, ctx.scope.previously].filter((n): n is string => n !== undefined);
    const managed = diffNamed({
      resourceType: "service-connection",
      desired,
      live,
      compareFields: (d, l) => compareFields(d, l, own),
      ctx,
      out: entries,
    });

    const warnings: string[] = [];
    const liveByName = new Map([...live].map(([n, l]) => [lower(n), l]));
    for (const [name, d] of Object.entries(desired)) {
      const l = liveByName.get(lower(name)) ?? (d.previously === undefined ? undefined : liveByName.get(lower(d.previously)));
      if (l === undefined) {
        for (const { variable } of secretVariables(name, d)) {
          if (process.env[variable] === undefined || process.env[variable] === "") {
            warnings.push(`service connection '${name}' cannot be created until ${variable} is set`);
          }
        }
      } else if (l.isReady === false) {
        warnings.push(`service connection '${l.name}' is not ready (operationStatus: ${operationText(l.operationStatus)})`);
      }
      for (const k of Object.keys(d.authorization?.parameters ?? {}).filter(isServiceAssigned)) {
        warnings.push(`service connection '${name}' declares authorization.parameters.${k}, which the service assigns; it is not compared or sent, so remove it from the policy`);
      }
      // The issuer is read from the live connection only: the service assigns it, and a create never sends one.
      const issuer = l?.parameters.workloadIdentityFederationIssuer;
      if (l !== undefined && isFederated(l.scheme) && issuerHost(issuer) === RETIRING_ISSUER_HOST) {
        warnings.push(`service connection '${l.name}' uses the issuer ${issuer}, and the ${RETIRING_ISSUER_HOST} issuer retires on ${RETIRING_ISSUER_DATE}`);
      }
      const subject = l === undefined ? undefined : renamedSubject(l, name);
      if (l !== undefined && subject !== undefined) {
        warnings.push(
          `renaming service connection '${l.name}' to '${name}' changes its federation subject from ${l.parameters.workloadIdentityFederationSubject} to ${subject}; update the federated credential in Microsoft Entra ID to match`,
        );
      }
    }
    return { entries, managedCounts: { "service-connection": managed }, warnings };
  },

  async apply({ client, scope, budget }, entry) {
    if (entry.kind === "create") {
      const d = entry.after as Desired;
      const name = entry.key;
      if (d.type === undefined) throw new Error(`service connection '${name}' needs a type to be created`);
      const scheme = d.authorization?.scheme;
      if (scheme === undefined) throw new Error(`service connection '${name}' needs authorization.scheme to be created`);
      // Read every secret before the first request, so a missing one creates nothing.
      const secrets: Record<string, string> = {};
      const missing: string[] = [];
      for (const { parameter, variable } of secretVariables(name, d)) {
        const value = process.env[variable];
        if (value === undefined || value === "") missing.push(variable);
        else secrets[parameter] = value;
      }
      if (missing.length > 0) {
        throw new Error(`service connection '${name}' was not created: set ${missing.join(", ")} to the secret value${missing.length > 1 ? "s" : ""}`);
      }
      const shared = sharedNames(d, [scope.project, scope.previously ?? scope.project]);
      const refs: ApiProjectReference[] = [];
      for (const project of [scope.project, ...shared]) {
        const id = await client.projectId(project, budget);
        refs.push({ name, ...(d.description === undefined ? {} : { description: d.description }), projectReference: { id, name: project } });
      }
      const declared = Object.entries(d.authorization?.parameters ?? {}).filter(([k]) => !isServiceAssigned(k));
      const parameters = { ...Object.fromEntries(declared), ...secrets };
      // A 400 may echo a parameter's value; no secret read from the environment leaves in an error.
      await withoutSecrets(Object.values(secrets), () =>
        client.send(
          "POST",
          "serviceEndpoints",
          ENDPOINTS,
          {
            name,
            type: d.type,
            ...(d.url === undefined ? {} : { url: d.url }),
            ...(d.description === undefined ? {} : { description: d.description }),
            owner: "library",
            authorization: { scheme, parameters },
            data: d.data ?? {},
            serviceEndpointProjectReferences: refs,
          },
          budget,
        ),
      );
      return;
    }

    if (entry.kind === "update") {
      const before = entry.before as LiveConnection;
      const fields = entry.fields ?? [];
      const rename = fields.find((f) => f.field === "name");
      const name = rename === undefined ? before.name : String(rename.after);
      const share = fields.find((f) => f.field === "sharedWith");
      const settings = fields.filter((f) => f.field !== "sharedWith");
      const path = `${ENDPOINTS}/${encodeURIComponent(before.id)}`;
      // The service keeps a connection's description on each project reference and ignores the top-level one,
      // so every reference a write sends carries the description that should hold after it.
      const changed = fields.find((f) => f.field === "description");
      const description = changed === undefined ? before.description : (changed.after as string | null | undefined);

      if (settings.length > 0) {
        const body: Record<string, unknown> = {
          id: before.id,
          name,
          type: before.type,
          url: before.url,
          description: before.description,
          owner: before.owner ?? "library",
          authorization: { scheme: before.scheme, parameters: { ...before.parameters } },
          data: { ...before.data },
          serviceEndpointProjectReferences: before.refs.map((r) => withDescription({ ...r, name }, description)),
        };
        const auth = body.authorization as { scheme: unknown; parameters: Record<string, unknown> };
        const data = body.data as Record<string, unknown>;
        for (const f of settings) {
          if (f.field === "type" || f.field === "url" || f.field === "description") body[f.field] = f.after;
          else if (f.field === "authorization.scheme") auth.scheme = f.after;
          else if (f.field.startsWith("authorization.parameters.")) auth.parameters[f.field.slice("authorization.parameters.".length)] = f.after;
          else if (f.field.startsWith("data.")) data[f.field.slice("data.".length)] = f.after;
        }
        await client.send("PUT", "serviceEndpoints", path, body, budget);
      }

      if (share !== undefined) {
        const have = new Set(before.sharedWith.map((p) => lower(p.name)));
        const want = (share.after as string[]) ?? [];
        const wantSet = new Set(want.map(lower));
        const added = want.filter((n) => !have.has(lower(n)));
        if (added.length > 0) {
          const refs: ApiProjectReference[] = [];
          for (const project of added) refs.push(withDescription({ name, projectReference: { id: await client.projectId(project, budget), name: project } }, description));
          await client.send("PATCH", "serviceEndpoints", path, refs, budget);
        }
        for (const p of before.sharedWith.filter((p) => !wantSet.has(lower(p.name)))) {
          await client.send("DELETE", "serviceEndpoints", path, undefined, budget, { projectIds: p.id });
        }
      }
      return;
    }

    if (entry.kind === "delete") {
      const before = entry.before as LiveConnection;
      const projectId = await client.projectId(scope.project, budget);
      // `projectIds` only: `deep` would delete the service principal in Microsoft Entra.
      await client.send("DELETE", "serviceEndpoints", `${ENDPOINTS}/${encodeURIComponent(before.id)}`, undefined, budget, { projectIds: projectId });
    }
  },

  fieldPath(scope, entry, field) {
    if (field === "name") return policyFieldPath(scope, "serviceConnections", entry.key, "previously");
    if (field === "authorization.scheme") return policyFieldPath(scope, "serviceConnections", entry.key, "authorization", "scheme");
    if (field.startsWith("authorization.parameters.")) {
      return policyFieldPath(scope, "serviceConnections", entry.key, "authorization", "parameters", field.slice("authorization.parameters.".length));
    }
    if (field.startsWith("data.")) return policyFieldPath(scope, "serviceConnections", entry.key, "data", field.slice("data.".length));
    return policyFieldPath(scope, "serviceConnections", entry.key, field);
  },

  /**
   * Every connection the project holds, shared ones included, with the
   * projects it is shared into by name. A credential is never written: an
   * authorization parameter the API returns as null, or whose name reads as
   * a credential, is listed in `secretParameters` with no value. The issuer
   * and subject the service assigns to a federated connection are left out.
   */
  async dump({ client, scope, budget }) {
    const own = lower(scope.project);
    const out: Record<string, ServiceConnectionConfig> = {};
    for (const e of await listServiceEndpoints(client, scope.project, budget)) {
      const c: ServiceConnectionConfig = {};
      if (typeof e.type === "string" && e.type !== "") c.type = e.type;
      if (typeof e.url === "string" && e.url !== "") c.url = e.url;
      if (typeof e.description === "string" && e.description !== "") c.description = e.description;
      const scheme = e.authorization?.scheme;
      const parameters: Record<string, string> = {};
      const secret: string[] = [];
      for (const [k, v] of Object.entries(e.authorization?.parameters ?? {})) {
        if (isServiceAssigned(k)) continue;
        if (v === null || CREDENTIAL_PARAMETER.test(k)) secret.push(k);
        else if (typeof v === "string") parameters[k] = v;
      }
      if (typeof scheme === "string" && scheme !== "") c.authorization = { scheme };
      if (Object.keys(parameters).length > 0) c.authorization = { ...c.authorization, parameters };
      if (secret.length > 0) c.secretParameters = secret.sort();
      const data: Record<string, string> = {};
      for (const [k, v] of Object.entries(e.data ?? {})) if (typeof v === "string") data[k] = v;
      if (Object.keys(data).length > 0) c.data = data;
      const shared = [
        ...new Set((e.serviceEndpointProjectReferences ?? []).map((r) => r.projectReference.name).filter((n): n is string => typeof n === "string" && lower(n) !== own)),
      ].sort((a, b) => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0));
      if (shared.length > 0) c.sharedWith = shared;
      out[e.name] = c;
    }
    return { config: Object.keys(out).length === 0 ? {} : { serviceConnections: out } };
  },
});
