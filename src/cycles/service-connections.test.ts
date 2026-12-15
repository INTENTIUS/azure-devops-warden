import { afterEach, describe, expect, it } from "vitest";
import { AzureDevOpsApiError } from "../auth/errors.js";
import type { ServiceConnectionConfig } from "../config/types.js";
import { serviceConnectionId } from "./_connections.js";
import { serviceConnectionsCycle as cycle, secretEnvName } from "./service-connections.js";
import { diffContext, fakeClient, makeBudget, projectScope } from "./_testutil.js";

const LIST = "Platform/_apis/serviceendpoint/endpoints";
const PROJECTS = { value: [{ id: "p-platform", name: "Platform" }, { id: "p-data", name: "Data" }, { id: "p-ops", name: "Ops" }] };
const A = "aaaaaaaa-0000-4000-8000-000000000001";

const ref = (id: string, name: string) => ({ projectReference: { id, name }, name: "deploy" });

function endpoint(over: Record<string, unknown> = {}) {
  return {
    id: A,
    name: "deploy",
    type: "azurerm",
    url: "https://management.azure.com/",
    description: "Deploys",
    owner: "library",
    isReady: true,
    authorization: { scheme: "ServicePrincipal", parameters: { tenantid: "t1", serviceprincipalid: "s1", serviceprincipalkey: null } },
    data: { subscriptionId: "sub1" },
    serviceEndpointProjectReferences: [ref("p-platform", "Platform")],
    ...over,
  };
}

const scopeOf = (serviceConnections?: Record<string, ServiceConnectionConfig>) => projectScope("Platform", serviceConnections === undefined ? {} : { serviceConnections });

async function plan(desired: Record<string, ServiceConnectionConfig>, live: unknown[], owned: string[] = []) {
  const client = fakeClient({ [`GET ${LIST}`]: live, "GET _apis/projects": PROJECTS });
  const scope = scopeOf(desired);
  const liveMap = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
  const out = cycle.diff(desired, liveMap, diffContext(scope, owned));
  return { client, scope, live: liveMap, ...out };
}

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

describe("service-connections cycle", () => {
  it("is a project cycle that owns service-connection and is declared by serviceConnections", () => {
    expect(cycle.verb).toBe("identity-assignment");
    expect(cycle.scopeKind).toBe("project");
    expect(cycle.ownedTypes).toEqual(["service-connection"]);
    expect(cycle.buildDesired(scopeOf())).toBeUndefined();
    expect(cycle.buildDesired(scopeOf({ deploy: { url: "https://x" } }))).toEqual({ deploy: { url: "https://x" } });
  });

  it("reads the project list with includeFailed and keeps ids and the other projects", async () => {
    const refs = [ref("p-platform", "Platform"), ref("p-data", "Data")];
    const { client, live } = await plan({ deploy: {} }, [endpoint({ serviceEndpointProjectReferences: refs })]);
    expect(client.calls[0]).toMatchObject({ method: "GET", area: "serviceEndpoints", path: LIST, query: { includeFailed: true } });
    expect(live.get("deploy")).toMatchObject({ id: A, scheme: "ServicePrincipal", sharedWith: [{ id: "p-data", name: "Data" }] });
  });

  it("compares nothing for a field the policy leaves out", async () => {
    const { entries } = await plan({ deploy: {} }, [endpoint()]);
    expect(entries).toEqual([]);
  });

  it("diffs the declared non-secret fields and never a field the API returns as null", async () => {
    const desired: Record<string, ServiceConnectionConfig> = {
      deploy: {
        type: "azurerm",
        url: "https://management.usgovcloudapi.net/",
        description: "Deploys",
        authorization: { scheme: "ServicePrincipal", parameters: { tenantid: "t2", serviceprincipalkey: "declared", serviceprincipalid: "s1" } },
        data: { subscriptionId: "sub2" },
      },
    };
    const { entries } = await plan(desired, [endpoint()]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.fields).toEqual([
      { field: "url", before: "https://management.azure.com/", after: "https://management.usgovcloudapi.net/" },
      { field: "authorization.parameters.tenantid", before: "t1", after: "t2" },
      { field: "data.subscriptionId", before: "sub1", after: "sub2" },
    ]);
    const nullUrl = await plan({ deploy: { url: "https://x" } }, [endpoint({ url: null })]);
    expect(nullUrl.entries).toEqual([]);
  });

  it("plans sharedWith as one field, without the scope's own project", async () => {
    const live = [endpoint({ serviceEndpointProjectReferences: [ref("p-platform", "Platform"), ref("p-data", "Data")] })];
    const a = await plan({ deploy: { sharedWith: ["Platform", "data"] } }, live);
    expect(a.entries).toEqual([]);
    const b = await plan({ deploy: { sharedWith: ["Ops"] } }, live);
    expect(b.entries[0]!.fields).toEqual([{ field: "sharedWith", before: ["Data"], after: ["Ops"] }]);
    const c = await plan({ deploy: { sharedWith: [] } }, live);
    expect(c.entries[0]!.fields).toEqual([{ field: "sharedWith", before: ["Data"], after: [] }]);
  });

  it("plans a rename as one update", async () => {
    const { entries } = await plan({ release: { previously: "deploy" } }, [endpoint()]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "update", key: "release", fields: [{ field: "name", before: "deploy", after: "release" }] });
  });

  it("deletes an undeclared connection only when service-connection is owned", async () => {
    const live = [endpoint(), endpoint({ id: "aaaaaaaa-0000-4000-8000-000000000002", name: "old" })];
    expect((await plan({ deploy: {} }, live)).entries).toEqual([]);
    const owned = await plan({ deploy: {} }, live, ["service-connection"]);
    expect(owned.entries).toMatchObject([{ kind: "delete", resourceType: "service-connection", key: "old" }]);
    expect(owned.managedCounts).toEqual({ "service-connection": 2 });
  });

  it("warns for a connection that is not ready, with its operationStatus", async () => {
    const { warnings } = await plan({ deploy: {} }, [endpoint({ isReady: false, operationStatus: { state: "Failed", statusMessage: "Tenant not found" } })]);
    expect(warnings).toEqual(["service connection 'deploy' is not ready (operationStatus: Failed: Tenant not found)"]);
  });

  it("warns for a federated connection whose issuer is on vstoken.dev.azure.com", async () => {
    const fed = (issuer: string) =>
      endpoint({ authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", workloadIdentityFederationIssuer: issuer } } });
    const old = await plan({ deploy: {} }, [fed("https://vstoken.dev.azure.com/0000")]);
    expect(old.warnings).toEqual(["service connection 'deploy' uses the issuer https://vstoken.dev.azure.com/0000, and the vstoken.dev.azure.com issuer retires on 2027-07-01"]);
    const current = await plan({ deploy: {} }, [fed("https://login.microsoftonline.com/t1/v2.0")]);
    expect(current.warnings).toEqual([]);
  });

  it("never compares the issuer and subject the service assigns, and warns that a declared one is ignored", async () => {
    const fed = endpoint({
      authorization: {
        scheme: "WorkloadIdentityFederation",
        parameters: { tenantid: "t1", workloadIdentityFederationIssuer: "https://login.microsoftonline.com/t1/v2.0", workloadIdentityFederationSubject: "/eid1/sc/o1/c1" },
      },
    });
    // A policy written by an earlier dump carries the issuer the connection had before it moved to the Entra issuer.
    const desired = {
      deploy: {
        authorization: {
          scheme: "WorkloadIdentityFederation",
          parameters: { tenantid: "t1", workloadIdentityFederationIssuer: "https://vstoken.dev.azure.com/0000", workloadIdentityFederationSubject: "sc://acme/Platform/deploy" },
        },
      },
    };
    const { entries, warnings } = await plan(desired, [fed]);
    expect(entries).toEqual([]);
    expect(warnings).toEqual([
      "service connection 'deploy' declares authorization.parameters.workloadIdentityFederationIssuer, which the service assigns; it is not compared or sent, so remove it from the policy",
      "service connection 'deploy' declares authorization.parameters.workloadIdentityFederationSubject, which the service assigns; it is not compared or sent, so remove it from the policy",
    ]);
  });

  it("warns that a rename changes the subject of a federated connection on the Azure DevOps issuer that it does not manage", async () => {
    const fed = (subject: string, creationMode?: string) =>
      endpoint({
        authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", workloadIdentityFederationSubject: subject } },
        data: creationMode === undefined ? {} : { creationMode },
      });
    const manual = await plan({ release: { previously: "deploy" } }, [fed("sc://acme/Platform/deploy", "Manual")]);
    expect(manual.warnings).toEqual([
      "renaming service connection 'deploy' to 'release' changes its federation subject from sc://acme/Platform/deploy to sc://acme/Platform/release; update the federated credential in Microsoft Entra ID to match",
    ]);
    const unknownMode = await plan({ release: { previously: "deploy" } }, [fed("sc://acme/Platform/deploy")]);
    expect(unknownMode.warnings).toHaveLength(1);
    const automatic = await plan({ release: { previously: "deploy" } }, [fed("sc://acme/Platform/deploy", "Automatic")]);
    expect(automatic.warnings).toEqual([]);
    const entra = await plan({ release: { previously: "deploy" } }, [fed("/eid1/sc/o1/c1", "Manual")]);
    expect(entra.warnings).toEqual([]);
  });

  it("warns on a dry run when a create lacks its secret variable", async () => {
    delete process.env.AZDO_SECRET_NEW_CONN;
    const { warnings } = await plan({ "new-conn": { type: "generic", secretParameters: ["password"] } }, []);
    expect(warnings).toEqual(["service connection 'new-conn' cannot be created until AZDO_SECRET_NEW_CONN is set"]);
  });

  it("names the secret variables from the connection and, for several, the parameter", () => {
    expect(secretEnvName("my deploy-1", "password", false)).toBe("AZDO_SECRET_MY_DEPLOY_1");
    expect(secretEnvName("deploy", "serviceprincipalkey", true)).toBe("AZDO_SECRET_DEPLOY_SERVICEPRINCIPALKEY");
  });

  it("gives the policy path of each field", () => {
    const scope = scopeOf();
    const e = { kind: "update", resourceType: "service-connection", key: "deploy" } as never;
    expect(cycle.fieldPath(scope, e, "name")).toBe("orgs.acme.projects.Platform.serviceConnections.deploy.previously");
    expect(cycle.fieldPath(scope, e, "authorization.parameters.tenantid")).toBe("orgs.acme.projects.Platform.serviceConnections.deploy.authorization.parameters.tenantid");
    expect(cycle.fieldPath(scope, e, "data.subscriptionId")).toBe("orgs.acme.projects.Platform.serviceConnections.deploy.data.subscriptionId");
    expect(cycle.fieldPath(scope, e, "sharedWith")).toBe("orgs.acme.projects.Platform.serviceConnections.deploy.sharedWith");
  });
});

describe("service-connections apply", () => {
  const run = async (desired: Record<string, ServiceConnectionConfig>, live: unknown[], owned: string[] = []) => {
    const p = await plan(desired, live, owned);
    for (const entry of p.entries) await cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, entry);
    return p.client.writes();
  };

  it("creates a federated connection with no secret and shares it into the named projects", async () => {
    const writes = await run(
      { ci: { type: "azurerm", url: "https://management.azure.com/", authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", serviceprincipalid: "s1" } }, data: { subscriptionId: "sub1" }, sharedWith: ["Data"] } },
      [],
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "POST", area: "serviceEndpoints", path: "_apis/serviceendpoint/endpoints" });
    expect(writes[0]!.body).toEqual({
      name: "ci",
      type: "azurerm",
      url: "https://management.azure.com/",
      owner: "library",
      authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", serviceprincipalid: "s1" } },
      data: { subscriptionId: "sub1" },
      serviceEndpointProjectReferences: [
        { name: "ci", projectReference: { id: "p-platform", name: "Platform" } },
        { name: "ci", projectReference: { id: "p-data", name: "Data" } },
      ],
    });
  });

  it("leaves the issuer and subject the service assigns out of a create", async () => {
    const writes = await run(
      {
        ci: {
          type: "azurerm",
          authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", workloadIdentityFederationIssuer: "https://vstoken.dev.azure.com/0000", workloadIdentityFederationSubject: "sc://acme/Platform/ci" } },
        },
      },
      [],
    );
    expect((writes[0]!.body as { authorization: unknown }).authorization).toEqual({ scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1" } });
  });

  it("reads the secret of a create from AZDO_SECRET_<NAME>", async () => {
    process.env.AZDO_SECRET_NEW_CONN = "s3cret";
    const writes = await run({ "new-conn": { type: "generic", url: "https://x", authorization: { scheme: "UsernamePassword", parameters: { username: "bot" } }, secretParameters: ["password"] } }, []);
    expect((writes[0]!.body as { authorization: unknown }).authorization).toEqual({ scheme: "UsernamePassword", parameters: { username: "bot", password: "s3cret" } });
  });

  it("redacts a secret a create's error echoes back", async () => {
    process.env.AZDO_SECRET_NEW_CONN = "s3cret-value";
    const desired = { "new-conn": { type: "generic", url: "https://x", authorization: { scheme: "UsernamePassword", parameters: { username: "bot" } }, secretParameters: ["password"] } };
    const client = fakeClient({
      [`GET ${LIST}`]: [],
      "GET _apis/projects": PROJECTS,
      "POST _apis/serviceendpoint/endpoints": new AzureDevOpsApiError("400 Bad Request: password 's3cret-value' is not valid", 400, "POST", "_apis/serviceendpoint/endpoints"),
    });
    const scope = scopeOf(desired);
    const live = await cycle.fetchLive({ client, scope, budget: makeBudget() }, desired);
    const { entries } = cycle.diff(desired, live, diffContext(scope, []));
    const err = await cycle.apply({ client, scope, budget: makeBudget() }, entries[0]!).catch((e: Error) => e);
    expect(err).toBeInstanceOf(AzureDevOpsApiError);
    expect(String(err)).toContain("[redacted]");
    expect(String(err)).not.toContain("s3cret-value");
  });

  it("fails a create whose variable is missing, naming it, and sends no write", async () => {
    delete process.env.AZDO_SECRET_NEW_CONN;
    const p = await plan({ "new-conn": { type: "generic", authorization: { scheme: "UsernamePassword" }, secretParameters: ["password"] } }, []);
    await expect(cycle.apply({ client: p.client, scope: p.scope, budget: makeBudget() }, p.entries[0]!)).rejects.toThrow(/AZDO_SECRET_NEW_CONN/);
    expect(p.client.writes()).toEqual([]);
  });

  it("updates with the live secret left null and the changed field set", async () => {
    const writes = await run({ deploy: { authorization: { parameters: { tenantid: "t2" } } } }, [endpoint()]);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "PUT", path: `_apis/serviceendpoint/endpoints/${A}` });
    const body = writes[0]!.body as { authorization: { parameters: Record<string, unknown> }; name: string; id: string };
    expect(body.authorization.parameters).toEqual({ tenantid: "t2", serviceprincipalid: "s1", serviceprincipalkey: null });
    expect(body).toMatchObject({ id: A, name: "deploy" });
  });

  it("a description change is sent on every project reference, where the service keeps it", async () => {
    const live = [endpoint({ serviceEndpointProjectReferences: [{ ...ref("p-platform", "Platform"), description: "Deploys" }, { ...ref("p-data", "Data"), description: "Deploys" }] })];
    const writes = await run({ deploy: { description: "Ships", sharedWith: ["Data", "Ops"] } }, live);
    expect(writes.map((w) => w.method)).toEqual(["PUT", "PATCH"]);
    const put = writes[0]!.body as { description: string; serviceEndpointProjectReferences: Array<{ description?: string; projectReference: { id: string } }> };
    expect(put.description).toBe("Ships");
    expect(put.serviceEndpointProjectReferences.map((r) => [r.projectReference.id, r.description])).toEqual([
      ["p-platform", "Ships"],
      ["p-data", "Ships"],
    ]);
    expect(writes[1]!.body).toEqual([{ name: "deploy", description: "Ships", projectReference: { id: "p-ops", name: "Ops" } }]);
  });

  it("an update of another field sends the live description on each reference", async () => {
    const writes = await run({ deploy: { url: "https://management.usgovcloudapi.net/" } }, [endpoint()]);
    expect(writes[0]!.body).toMatchObject({ serviceEndpointProjectReferences: [{ name: "deploy", description: "Deploys", projectReference: { id: "p-platform" } }] });
  });

  it("shares with PATCH and unshares with DELETE projectIds, and neither sends deep", async () => {
    const live = [endpoint({ serviceEndpointProjectReferences: [ref("p-platform", "Platform"), ref("p-data", "Data")] })];
    const writes = await run({ deploy: { sharedWith: ["Ops"] } }, live);
    expect(writes.map((w) => w.method)).toEqual(["PATCH", "DELETE"]);
    expect(writes[0]).toMatchObject({ path: `_apis/serviceendpoint/endpoints/${A}`, body: [{ name: "deploy", description: "Deploys", projectReference: { id: "p-ops", name: "Ops" } }] });
    expect(writes[1]).toMatchObject({ path: `_apis/serviceendpoint/endpoints/${A}`, query: { projectIds: "p-data" } });
    expect(writes[1]!.query).not.toHaveProperty("deep");
  });

  it("deletes from the scope's project with projectIds and no deep", async () => {
    const writes = await run({ other: { type: "generic", authorization: { scheme: "None" } } }, [endpoint()], ["service-connection"]);
    const del = writes.find((w) => w.method === "DELETE")!;
    expect(del).toMatchObject({ path: `_apis/serviceendpoint/endpoints/${A}`, query: { projectIds: "p-platform" } });
    expect(del.query).not.toHaveProperty("deep");
  });
});

describe("service-connections dump", () => {
  it("leaves out the issuer and subject the service assigns to a federated connection", async () => {
    const fed = endpoint({
      authorization: {
        scheme: "WorkloadIdentityFederation",
        parameters: {
          tenantid: "t1",
          serviceprincipalid: "s1",
          workloadIdentityFederationIssuer: "https://vstoken.dev.azure.com/0000",
          workloadIdentityFederationIssuerType: "AzureDevOps",
          workloadIdentityFederationSubject: "sc://acme/Platform/deploy",
        },
      },
    });
    const client = fakeClient({ [`GET ${LIST}`]: [fed] });
    const part = await cycle.dump!({ client, scope: projectScope("Platform"), budget: makeBudget(), projects: ["Platform"] });
    const deploy = (part.config as { serviceConnections: Record<string, ServiceConnectionConfig> }).serviceConnections.deploy!;
    expect(deploy.authorization).toEqual({ scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t1", serviceprincipalid: "s1" } });
    expect(deploy.secretParameters).toBeUndefined();
  });
});

describe("serviceConnectionId", () => {
  it("resolves a name to its id without regard to case, and a missing name is a 404", async () => {
    const client = fakeClient({ [`GET ${LIST}`]: [endpoint()] });
    expect(await serviceConnectionId(client, "Platform", "DEPLOY", makeBudget())).toBe(A);
    await expect(serviceConnectionId(client, "Platform", "nope", makeBudget())).rejects.toMatchObject({ status: 404 });
  });
});
