/**
 * Identities, shaped as `Identity` in the 7.1 reference (ims/identities/read-identities):
 *
 *   GET _apis/identities?searchFilter=General&filterValue={name}&queryMembership=None
 *   GET _apis/identities?identityIds={id,id}&queryMembership=None
 *
 * A search matches the display name, account name or mail address that contains
 * the value, without regard to case, as the "General" filter does. A group's
 * display name carries the `[scope]\` prefix the service puts there.
 *
 * Seed shape: `identities: [{ name: "Jane Doe", mail: "jane@acme.example" }, { name: "Release Approvers", group: true }]`.
 */

import { badRequest, ok } from "../http.mjs";

function view(org, i) {
  const props = {
    SchemaClassName: { $type: "System.String", $value: i.group ? "Group" : "User" },
    Account: { $type: "System.String", $value: i.mail ?? i.name },
  };
  if (i.mail) props.Mail = { $type: "System.String", $value: i.mail };
  return {
    id: i.id,
    descriptor: `Microsoft.TeamFoundation.Identity;${i.id}`,
    providerDisplayName: i.group ? `[${org.name}]\\${i.name}` : i.name,
    isActive: true,
    ...(i.group ? { isContainer: true } : {}),
    members: [],
    memberOf: [],
    memberIds: [],
    properties: props,
    resourceVersion: 2,
    metaTypeId: i.group ? 255 : 0,
  };
}

export function findIdentityByName(org, name) {
  return org.identities.find((i) => i.name.toLowerCase() === String(name).toLowerCase());
}

export default {
  name: "identities",

  init(org) {
    org.identities = [];
  },

  seed(org, orgSeed, ctx) {
    for (const i of orgSeed.identities ?? []) {
      if (findIdentityByName(org, i.name)) continue;
      org.identities.push({ id: ctx.newId(), name: i.name, mail: i.mail, group: i.group === true });
    }
  },

  routes: [
    {
      method: "GET",
      path: "_apis/identities",
      area: "identities",
      handle(ctx) {
        const ids = ctx.query.get("identityIds");
        if (ids !== null) {
          const want = new Set(ids.split(",").map((s) => s.trim().toLowerCase()));
          return ok({ count: 0, value: ctx.org.identities.filter((i) => want.has(i.id.toLowerCase())).map((i) => view(ctx.org, i)) });
        }
        if (ctx.query.get("searchFilter") !== "General") return badRequest("The mock reads identities by searchFilter=General or by identityIds.");
        const needle = (ctx.query.get("filterValue") ?? "").toLowerCase();
        const value = ctx.org.identities.filter((i) => [i.name, i.mail].some((s) => s && s.toLowerCase().includes(needle))).map((i) => view(ctx.org, i));
        return ok({ count: value.length, value });
      },
    },
  ],
};
