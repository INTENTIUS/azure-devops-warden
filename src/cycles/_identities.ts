/**
 * Identities by name, for the cycles that put a user or a group in a setting
 * (the approvers of an environment check).
 *
 *   GET _apis/identities?searchFilter=General&filterValue={name}&queryMembership=None   name to identity
 *   GET _apis/identities?identityIds={id,id}&queryMembership=None                      ids to names
 *
 * The first is the reference's "By Name" sample. A name matches an identity
 * when it equals, without regard to case, the identity's display name, its
 * account name, its mail address or, for a group, its display name without the
 * `[scope]\` prefix the service puts in front. A name that matches none is an
 * error naming it; one that matches several identities is an error as well.
 * Both are mistakes in the policy, so they exit 2, as an unknown branch policy
 * reviewer does.
 */

import type { RateBudget } from "@intentius/chant/reconcile";
import type { AzureDevOpsClient } from "../auth/client.js";
import { GovernanceConfigError } from "../config/errors.js";

interface ApiIdentity {
  id: string;
  providerDisplayName?: string;
  customDisplayName?: string;
  properties?: Record<string, { $value?: unknown } | undefined>;
}

export interface Identity {
  id: string;
  /** The name to show: the display name the service gives. */
  name: string;
}

const prop = (i: ApiIdentity, key: string): string | undefined => {
  const v = i.properties?.[key]?.$value;
  return typeof v === "string" && v !== "" ? v : undefined;
};

const displayOf = (i: ApiIdentity): string => i.customDisplayName || i.providerDisplayName || prop(i, "Account") || i.id;

function namesOf(i: ApiIdentity): string[] {
  const provider = i.providerDisplayName;
  const unscoped = provider?.includes("\\") ? provider.slice(provider.lastIndexOf("\\") + 1) : undefined;
  return [provider, i.customDisplayName, unscoped, prop(i, "Account"), prop(i, "Mail")].filter((n): n is string => !!n).map((n) => n.toLowerCase());
}

const cache = new WeakMap<AzureDevOpsClient, Map<string, Identity>>();

/** Resolve each name to its identity. Throws on the first name that matches none, or more than one. */
export async function resolveIdentities(client: AzureDevOpsClient, names: readonly string[], budget: RateBudget): Promise<Map<string, Identity>> {
  let known = cache.get(client);
  if (!known) cache.set(client, (known = new Map()));
  const out = new Map<string, Identity>();
  for (const name of names) {
    const key = name.toLowerCase();
    let hit = known.get(key);
    if (!hit) {
      const found = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
        searchFilter: "General",
        filterValue: name,
        queryMembership: "None",
      });
      const list = Array.isArray(found) ? found : (found.value ?? []);
      const matches = list.filter((i) => namesOf(i).includes(key));
      const ids = new Set(matches.map((m) => m.id));
      if (ids.size === 0) throw new GovernanceConfigError(`approver '${name}' matches no user or group in organization '${client.organization}'`);
      if (ids.size > 1) throw new GovernanceConfigError(`approver '${name}' matches ${ids.size} identities in organization '${client.organization}'; use a name that matches one`);
      hit = { id: matches[0].id, name: displayOf(matches[0]) };
      known.set(key, hit);
    }
    out.set(key, hit);
  }
  return out;
}

/** The display name of each identity id, for ids the policy did not name. An id the service does not return keeps no entry. */
export async function identityNames(client: AzureDevOpsClient, ids: readonly string[], budget: RateBudget): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const found = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
    identityIds: ids.join(","),
    queryMembership: "None",
  });
  for (const i of Array.isArray(found) ? found : (found.value ?? [])) out.set(i.id, displayOf(i));
  return out;
}

/**
 * For `dump`: a name for each identity id that resolves back to that id and
 * no other, so a dumped approver or reviewer resolves on the next reconcile.
 * The candidates, in order: the display name, a group's name without its
 * `[scope]\` prefix, the provider's display name, the mail address and the
 * account name. An id with no such name, or one the service does not return,
 * keeps no entry, and the caller leaves out what names it.
 */
export async function writableIdentityNames(client: AzureDevOpsClient, ids: readonly string[], budget: RateBudget): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return out;
  const found = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
    identityIds: wanted.join(","),
    queryMembership: "None",
  });
  const searched = new Map<string, Set<string>>();
  const idsNamed = async (name: string): Promise<Set<string>> => {
    const key = name.toLowerCase();
    let hit = searched.get(key);
    if (!hit) {
      const res = await client.get<{ value?: ApiIdentity[] } | ApiIdentity[]>("identities", "_apis/identities", budget, {
        searchFilter: "General",
        filterValue: name,
        queryMembership: "None",
      });
      const list = Array.isArray(res) ? res : (res.value ?? []);
      hit = new Set(list.filter((i) => namesOf(i).includes(key)).map((i) => i.id.toLowerCase()));
      searched.set(key, hit);
    }
    return hit;
  };
  for (const i of Array.isArray(found) ? found : (found.value ?? [])) {
    const asked = wanted.find((w) => w.toLowerCase() === i.id.toLowerCase());
    if (asked === undefined) continue;
    const provider = i.providerDisplayName;
    const unscoped = provider?.includes("\\") ? provider.slice(provider.lastIndexOf("\\") + 1) : undefined;
    const candidates = [i.customDisplayName, unscoped, provider, prop(i, "Mail"), prop(i, "Account")].filter((n): n is string => !!n);
    for (const name of [...new Set(candidates)]) {
      const hits = await idsNamed(name);
      if (hits.size === 1 && hits.has(i.id.toLowerCase())) {
        out.set(asked, name);
        break;
      }
    }
  }
  return out;
}
