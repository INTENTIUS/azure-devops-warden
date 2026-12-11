/**
 * The `variable-groups` cycle: the variable groups the policy declares in a
 * project, and their variables.
 *
 *   GET    {project}/_apis/distributedtask/variablegroups         list
 *   GET    {project}/_apis/distributedtask/variablegroups/{id}    one group, read again before each update
 *   POST   _apis/distributedtask/variablegroups                   create the group with its variables
 *   PUT    _apis/distributedtask/variablegroups/{id}              replaces the whole group
 *   DELETE _apis/distributedtask/variablegroups/{id}?projectIds=  removes the group from this project
 *
 * A group is the `variable-group` type and a variable in it the `variable`
 * type, keyed `<group>/<variable>`. Because an update is a PUT of the whole
 * group, each write reads the group again and sends every variable back as it
 * is, changing only the one the entry names. A secret variable comes back
 * with a null value; it is sent back the same way and the service keeps it.
 *
 * Secrets. The API never returns a secret's value, so a secret variable is
 * reconciled by presence, by its secret flag and by `isReadOnly`. A secret is
 * written only when it is created, when a plain variable becomes secret, or
 * when the policy declares `rotate: true`; the value is read from the
 * environment variable `AZDO_SECRET_<GROUP>_<NAME>` at apply time. No value is
 * put in a change entry, a plan line or an error message.
 *
 * A group whose `type` is not `Vsts` (a Key Vault link, which the 7.1
 * reference does not document) is read and reported as a warning, and is
 * never written or deleted.
 *
 * Descriptions and sharing. The service keeps a group's description on each
 * entry of `variableGroupProjectReferences` and ignores the top-level
 * `description` of a write; a project-scoped read reports the description of
 * that project's reference. Every write therefore puts the description on
 * each reference it sends. The list returns the references as null, so a
 * group whose `sharedWith` the policy declares is read again by id.
 */

import type { ChangeSetEntry, FieldChange, RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";
import { AzureDevOpsApiError } from "../auth/errors.js";
import { redact } from "../auth/secret.js";
import type { VariableConfig, VariableGroupConfig } from "../config/types.js";
import { declaredFieldChanges, defineCycle, diffNamed, isNotFound, policyFieldPath } from "./_shared.js";
import {
  VARIABLE_GROUPS_WRITE_PATH,
  getVariableGroup,
  listVariableGroups,
  variableGroupId,
  type ApiVariableGroup,
  type ApiVariableGroupRef,
  type ApiVariableValue,
} from "./_variable-groups.js";

export interface LiveVariable {
  isSecret: boolean;
  isReadOnly: boolean;
  /** Absent for a secret variable. */
  value?: string;
}

/** A group as the cycle compares it. `id` rides along for the write and is never compared. */
export interface LiveGroup {
  id: number;
  name: string;
  description: string;
  /** True for a group the service holds (`Vsts`); false for a Key Vault link or any other type. */
  managed: boolean;
  type: string;
  /** Names of the other projects the group is shared with, sorted. */
  sharedWith: string[];
  variables: Map<string, LiveVariable>;
}

interface Desired {
  previously?: string;
  description?: string;
  sharedWith?: string[];
  variables?: Record<string, VariableConfig>;
}

/** The environment variable a secret's value is read from: `AZDO_SECRET_<GROUP>_<NAME>`, upper case, other characters as `_`. */
export function secretEnvName(group: string, variable: string): string {
  const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return `AZDO_SECRET_${norm(group)}_${norm(variable)}`;
}

const lower = (s: string): string => s.toLowerCase();
const byLower = (a: string, b: string): number => (lower(a) < lower(b) ? -1 : lower(a) > lower(b) ? 1 : 0);

function sharedNames(scope: { project: string; previously?: string }, refs: ApiVariableGroupRef[] | null | undefined): string[] {
  const own = new Set([lower(scope.project), ...(scope.previously === undefined ? [] : [lower(scope.previously)])]);
  const names = (refs ?? []).map((r) => r.projectReference?.name).filter((n): n is string => typeof n === "string" && !own.has(lower(n)));
  return [...new Set(names)].sort(byLower);
}

function toLive(scope: { project: string; previously?: string }, g: ApiVariableGroup): LiveGroup {
  const variables = new Map<string, LiveVariable>();
  for (const [name, v] of Object.entries(g.variables ?? {})) {
    const isSecret = v.isSecret === true;
    variables.set(name, { isSecret, isReadOnly: v.isReadOnly === true, ...(isSecret || typeof v.value !== "string" ? {} : { value: v.value }) });
  }
  const type = g.type ?? "Vsts";
  return { id: g.id, name: g.name, description: g.description ?? "", managed: type === "Vsts", type, sharedWith: sharedNames(scope, g.variableGroupProjectReferences), variables };
}

function groupChanges(d: Desired, l: LiveGroup): FieldChange[] {
  const out = declaredFieldChanges({ description: d.description }, l, ["description"]);
  if (d.sharedWith !== undefined && d.sharedWith.map(lower).join("\n") !== l.sharedWith.map(lower).join("\n")) {
    out.push({ field: "sharedWith", before: l.sharedWith, after: d.sharedWith });
  }
  return out;
}

/** Whether the policy wants the variable secret: `secret` as declared, plain when only a value is declared, unmanaged otherwise. */
const wantsSecret = (d: VariableConfig): boolean | undefined => d.secret ?? (d.value !== undefined ? false : undefined);

function variableChanges(d: VariableConfig, l: LiveVariable): FieldChange[] {
  const out: FieldChange[] = [];
  const secret = wantsSecret(d);
  if (secret !== undefined && secret !== l.isSecret) out.push({ field: "secret", before: l.isSecret, after: secret });
  if (secret === false && d.value !== undefined && (l.isSecret || d.value !== l.value)) {
    out.push({ field: "value", before: l.isSecret ? undefined : l.value, after: d.value });
  }
  if (d.isReadOnly !== undefined && d.isReadOnly !== l.isReadOnly) out.push({ field: "isReadOnly", before: l.isReadOnly, after: d.isReadOnly });
  if (secret === true && d.rotate === true) out.push({ field: "rotate", before: false, after: true });
  return out;
}

/** What a created variable carries in its entry: a plain value, or only the fact that it is secret. */
function createdVariable(d: VariableConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (wantsSecret(d) === true) out.secret = true;
  else if (d.value !== undefined) out.value = d.value;
  if (d.isReadOnly !== undefined) out.isReadOnly = d.isReadOnly;
  return out;
}

/** Runs `fn`; an error it throws has every `secrets` value replaced before it leaves. */
async function withoutSecrets<T>(secrets: string[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (secrets.length === 0 || !(err instanceof Error)) throw err;
    const message = redact(err.message, secrets);
    if (message === err.message) throw err;
    if (err instanceof AzureDevOpsApiError) throw new AzureDevOpsApiError(message, err.status, err.method, err.path);
    throw new Error(message);
  }
}

function secretFromEnv(group: string, variable: string): string {
  const name = secretEnvName(group, variable);
  const v = process.env[name];
  if (v === undefined || v === "") throw new Error(`variable '${group}/${variable}' is secret and its value is not available: set ${name}`);
  return v;
}

function splitKey(key: string): { group: string; name: string } {
  const i = key.lastIndexOf("/");
  return { group: key.slice(0, i), name: key.slice(i + 1) };
}

async function projectRef(client: AzureDevOpsClient, project: string, group: string, description: string | undefined, budget: RateBudget): Promise<ApiVariableGroupRef> {
  return { name: group, ...(description === undefined ? {} : { description }), projectReference: { id: await client.projectId(project, budget), name: project } };
}

export const variableGroupsCycle = defineCycle({
  name: "variable-groups",
  verb: "secret-material",
  scopeKind: "project",
  ownedTypes: ["variable-group", "variable"],

  buildDesired(scope) {
    const groups = scope.config.variableGroups;
    if (groups === undefined) return undefined;
    const own = lower(scope.project);
    return Object.fromEntries(
      Object.entries(groups).map(([name, g]: [string, VariableGroupConfig]) => {
        for (const [vn, v] of Object.entries(g.variables ?? {})) {
          if (v.secret === true && v.value !== undefined) {
            throw new Error(`variable '${name}/${vn}' is secret and declares a value; a secret's value is read from ${secretEnvName(name, vn)}, never from the policy`);
          }
        }
        const sharedWith = g.sharedWith === undefined ? undefined : [...new Set(g.sharedWith.filter((p) => lower(p) !== own))].sort(byLower);
        return [name, { previously: g.previously, description: g.description, sharedWith, variables: g.variables } as Desired];
      }),
    );
  },

  /** Groups and their variables, the two types the diff writes entries for. */
  declaredObjects: (desired) => Object.values(desired).reduce((n, g) => n + 1 + Object.keys(g.variables ?? {}).length, 0),

  async fetchLive({ client, scope, budget }): Promise<Map<string, LiveGroup>> {
    let groups: ApiVariableGroup[];
    let from = scope.project;
    try {
      groups = await listVariableGroups(client, scope.project, budget);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (scope.previously !== undefined) {
        try {
          from = scope.previously;
          groups = await listVariableGroups(client, scope.previously, budget);
        } catch (err2) {
          if (!isNotFound(err2)) throw err2;
          groups = [];
        }
      } else if (scope.config.create === true) {
        groups = [];
      } else {
        throw new AzureDevOpsApiError(`project '${scope.project}' was not found in organization '${client.organization}'`, 404, "GET", "_apis/distributedtask/variablegroups");
      }
    }
    // The list carries no project references (they come back null), so a group whose sharing the policy
    // declares is read again by id, which carries them.
    const sharing = new Set(
      Object.entries(scope.config.variableGroups ?? {})
        .filter(([, g]) => g.sharedWith !== undefined)
        .flatMap(([n, g]) => [lower(n), ...(g.previously === undefined ? [] : [lower(g.previously)])]),
    );
    const read = await withReferences(client, from, groups, (g) => sharing.has(lower(g.name)), budget);
    return new Map(read.map((g) => [g.name, toLive(scope, g)]));
  },

  diff(desired, live, ctx) {
    const entries: ChangeSetEntry[] = [];
    const warnings: string[] = [];
    for (const g of live.values()) {
      if (!g.managed) {
        const declared = Object.keys(desired).some((n) => lower(n) === lower(g.name));
        warnings.push(
          `variable group '${g.name}' has type '${g.type}' (a Key Vault link or another provider); it is ${declared ? "declared but " : ""}not reconciled and none of its variables are written`,
        );
      }
    }
    const reported = new Set([...live.values()].filter((g) => !g.managed).map((g) => lower(g.name)));
    const managed = new Map([...live].filter(([, g]) => g.managed));
    const wanted = Object.fromEntries(Object.entries(desired).filter(([n]) => !reported.has(lower(n))));

    diffNamed({ resourceType: "variable-group", desired: wanted, live: managed, compareFields: groupChanges, ctx, out: entries });

    const liveByLower = new Map([...managed].map(([n, g]) => [lower(n), g]));
    let variableCount = 0;
    for (const [name, d] of Object.entries(wanted)) {
      if (d.variables === undefined) continue;
      const g = liveByLower.get(lower(name)) ?? (d.previously === undefined ? undefined : liveByLower.get(lower(d.previously)));
      if (!g) continue; // a group to be created carries its variables in the create
      variableCount += diffNamed({
        resourceType: "variable",
        desired: d.variables,
        live: g.variables,
        compareFields: variableChanges,
        ctx,
        out: entries,
        keyPrefix: `${name}/`,
      });
    }
    return { entries, managedCounts: { "variable-group": managed.size, variable: variableCount }, warnings };
  },

  async apply({ client, scope, budget }, entry) {
    const project = scope.project;
    if (entry.resourceType === "variable-group") {
      if (entry.kind === "create") return createGroup(client, project, entry, budget);
      if (entry.kind === "delete") {
        const projectId = await client.projectId(project, budget);
        await client.send("DELETE", "variableGroups", `${VARIABLE_GROUPS_WRITE_PATH}/${(entry.before as LiveGroup).id}`, undefined, budget, { projectIds: projectId });
        return;
      }
      return updateGroup(client, project, entry, budget);
    }
    return writeVariable(client, project, entry, budget);
  },

  fieldPath(scope, entry, field) {
    if (entry.resourceType === "variable-group") {
      return policyFieldPath(scope, "variableGroups", entry.key, field === "name" ? "previously" : field);
    }
    const { group, name } = splitKey(entry.key);
    return policyFieldPath(scope, "variableGroups", group, "variables", name, field);
  },

  /**
   * Every group the project holds, shared ones included, with its variables.
   * A plain variable is written with its value; a secret one as
   * `secret: true` with no value, since the API never returns it. A group
   * that is not `Vsts` (a Key Vault link) is named in a note and left out.
   */
  async dump({ client, scope, budget }) {
    const out: Record<string, VariableGroupConfig> = {};
    const notes: string[] = [];
    const groups = await listVariableGroups(client, scope.project, budget);
    for (const api of await withReferences(client, scope.project, groups, (g) => (g.type ?? "Vsts") === "Vsts", budget)) {
      const g = toLive(scope, api);
      if (!g.managed) {
        notes.push(`variable group ${g.name} has type '${g.type}' (a Key Vault link or another provider); the warden does not reconcile it`);
        continue;
      }
      const group: VariableGroupConfig = {};
      if (g.description !== "") group.description = g.description;
      if (g.sharedWith.length > 0) group.sharedWith = g.sharedWith;
      const variables: Record<string, VariableConfig> = {};
      for (const [name, v] of g.variables) {
        const variable: VariableConfig = v.isSecret ? { secret: true } : v.value !== undefined ? { value: v.value } : {};
        if (v.isReadOnly) variable.isReadOnly = true;
        variables[name] = variable;
      }
      if (Object.keys(variables).length > 0) group.variables = variables;
      out[g.name] = group;
    }
    return { config: Object.keys(out).length === 0 ? {} : { variableGroups: out }, notes };
  },
});

/**
 * The groups of a list, each one `wanted` picks read again by id when the
 * list left out its project references, as the service's list does.
 */
async function withReferences(
  client: AzureDevOpsClient,
  project: string,
  groups: ApiVariableGroup[],
  wanted: (g: ApiVariableGroup) => boolean,
  budget: RateBudget,
): Promise<ApiVariableGroup[]> {
  const out: ApiVariableGroup[] = [];
  for (const g of groups) {
    out.push(Array.isArray(g.variableGroupProjectReferences) || !wanted(g) ? g : await getVariableGroup(client, project, g.id, budget));
  }
  return out;
}

async function createGroup(client: AzureDevOpsClient, project: string, entry: ChangeSetEntry, budget: RateBudget): Promise<void> {
  const after = entry.after as Desired;
  const declared = Object.entries(after.variables ?? {});
  if (declared.length === 0) throw new Error(`variable group '${entry.key}' declares no variables; a group is created with at least one`);
  const variables: Record<string, ApiVariableValue> = {};
  const secrets: string[] = [];
  for (const [name, v] of declared) {
    if (wantsSecret(v) === true) {
      const value = secretFromEnv(entry.key, name);
      secrets.push(value);
      variables[name] = { value, isSecret: true, ...(v.isReadOnly === undefined ? {} : { isReadOnly: v.isReadOnly }) };
    } else {
      variables[name] = { value: v.value ?? "", ...(v.isReadOnly === undefined ? {} : { isReadOnly: v.isReadOnly }) };
    }
  }
  const refs = [project, ...(after.sharedWith ?? [])];
  const variableGroupProjectReferences = await Promise.all(refs.map((p) => projectRef(client, p, entry.key, after.description, budget)));
  const body = { name: entry.key, description: after.description ?? "", type: "Vsts", variables, variableGroupProjectReferences };
  await withoutSecrets(secrets, () => client.send("POST", "variableGroups", VARIABLE_GROUPS_WRITE_PATH, body, budget));
}

/**
 * The PUT body of a group read fresh, with `variables` and the references as
 * given. The service keeps the description on each project reference and
 * ignores the top-level one, so each reference carries the description the
 * group should have after the write.
 */
function putBody(fresh: ApiVariableGroup, name: string, description: string | undefined, variables: Record<string, ApiVariableValue>, refs: ApiVariableGroupRef[]) {
  const text = description ?? fresh.description ?? "";
  return {
    name,
    description: text,
    type: fresh.type ?? "Vsts",
    ...(fresh.providerData === undefined ? {} : { providerData: fresh.providerData }),
    variables,
    variableGroupProjectReferences: refs.map((r) => ({ ...r, name, description: text })),
  };
}

async function updateGroup(client: AzureDevOpsClient, project: string, entry: ChangeSetEntry, budget: RateBudget): Promise<void> {
  const id = (entry.before as LiveGroup).id;
  const fresh = await getVariableGroup(client, project, id, budget);
  const f = new Map((entry.fields ?? []).map((x) => [x.field, x.after]));
  const description = (f.get("description") as string | undefined) ?? fresh.description;
  let refs = fresh.variableGroupProjectReferences ?? [];
  if (f.has("sharedWith")) {
    const wanted = f.get("sharedWith") as string[];
    const ownId = await client.projectId(project, budget);
    const kept = refs.filter((r) => r.projectReference?.id === ownId || lower(r.projectReference?.name ?? "") === lower(project) || wanted.some((w) => lower(w) === lower(r.projectReference?.name ?? "")));
    const have = new Set(kept.map((r) => lower(r.projectReference?.name ?? "")));
    if (!have.has(lower(project))) kept.push(await projectRef(client, project, fresh.name, description, budget));
    for (const w of wanted) if (!have.has(lower(w))) kept.push(await projectRef(client, w, fresh.name, description, budget));
    refs = kept;
  }
  const body = putBody(fresh, (f.get("name") as string | undefined) ?? fresh.name, description, { ...(fresh.variables ?? {}) }, refs);
  await client.send("PUT", "variableGroups", `${VARIABLE_GROUPS_WRITE_PATH}/${id}`, body, budget);
}

async function writeVariable(client: AzureDevOpsClient, project: string, entry: ChangeSetEntry, budget: RateBudget): Promise<void> {
  const { group, name } = splitKey(entry.key);
  const id = await variableGroupId(client, project, group, budget);
  const fresh = await getVariableGroup(client, project, id, budget);
  const variables: Record<string, ApiVariableValue> = { ...(fresh.variables ?? {}) };
  const existing = Object.keys(variables).find((k) => lower(k) === lower(name));
  const secrets: string[] = [];

  if (entry.kind === "delete") {
    if (existing !== undefined) delete variables[existing];
  } else if (entry.kind === "create") {
    const after = entry.after as VariableConfig;
    const readOnly = after.isReadOnly === undefined ? {} : { isReadOnly: after.isReadOnly };
    if (wantsSecret(after) === true) {
      const value = secretFromEnv(group, name);
      secrets.push(value);
      variables[name] = { value, isSecret: true, ...readOnly };
    } else {
      variables[name] = { value: after.value ?? "", ...readOnly };
    }
  } else {
    if (existing === undefined) throw new Error(`variable '${entry.key}' is not in the group any more`);
    const f = new Map((entry.fields ?? []).map((x) => [x.field, x.after]));
    const current = variables[existing];
    const isSecret = f.has("secret") ? f.get("secret") === true : current.isSecret === true;
    const readOnly = f.has("isReadOnly") ? f.get("isReadOnly") === true : current.isReadOnly;
    const next: ApiVariableValue = { ...current, ...(readOnly === undefined ? {} : { isReadOnly: readOnly }) };
    if (isSecret) {
      next.isSecret = true;
      if (f.has("secret") || f.has("rotate")) {
        const value = secretFromEnv(group, name);
        secrets.push(value);
        next.value = value;
      }
    } else {
      delete next.isSecret;
      if (f.has("value")) next.value = f.get("value") as string;
      else if (current.isSecret === true) throw new Error(`variable '${entry.key}' stops being secret but the policy declares no value`);
    }
    variables[existing] = next;
  }

  const body = putBody(fresh, fresh.name, undefined, variables, fresh.variableGroupProjectReferences ?? []);
  await withoutSecrets(secrets, () => client.send("PUT", "variableGroups", `${VARIABLE_GROUPS_WRITE_PATH}/${id}`, body, budget));
}
