import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadGovernanceConfig } from "./load.js";
import { PolicyValidationError } from "./errors.js";
import { policyIssues } from "./validate.js";

const policy = (serviceConnections: Record<string, unknown>) => ({ orgs: { acme: { projects: { Platform: { serviceConnections } } } } });
const at = "orgs.acme.projects.Platform.serviceConnections";

describe("credentials typed into a service connection's parameters", () => {
  it("a parameter whose name reads as a credential exits 2 at load and names its variable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adw-connection-check-"));
    const file = join(dir, "governance.yml");
    writeFileSync(
      file,
      `orgs:
  acme:
    projects:
      Platform:
        serviceConnections:
          registry:
            type: dockerregistry
            authorization:
              scheme: UsernamePassword
              parameters: { username: bot, password: hunter2 }
`,
    );
    const err = await loadGovernanceConfig(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyValidationError);
    expect((err as PolicyValidationError).exitCode).toBe(2);
    expect((err as PolicyValidationError).issues).toEqual([
      {
        path: `${at}.registry.authorization.parameters.password`,
        message: "is a credential, and a policy never holds one: list it in secretParameters and set AZDO_SECRET_REGISTRY when the connection is created",
      },
    ]);
    expect(String(err)).not.toContain("hunter2");
  });

  it("a parameter listed in secretParameters is refused too, and several secrets name the parameter in the variable", () => {
    const issues = policyIssues(
      policy({ deploy: { authorization: { scheme: "ServicePrincipal", parameters: { tenantid: "t", serviceprincipalid: "s1", certificate: "x" } }, secretParameters: ["serviceprincipalkey", "tenantid"] } }),
    );
    expect(issues.map((i) => [i.path, i.message.split(": ")[1]])).toEqual([
      [`${at}.deploy.authorization.parameters.tenantid`, "list it in secretParameters and set AZDO_SECRET_DEPLOY_TENANTID when the connection is created"],
      [`${at}.deploy.authorization.parameters.certificate`, "list it in secretParameters and set AZDO_SECRET_DEPLOY_CERTIFICATE when the connection is created"],
    ]);
  });

  it("plain parameters pass", () => {
    expect(policyIssues(policy({ deploy: { authorization: { scheme: "WorkloadIdentityFederation", parameters: { tenantid: "t", serviceprincipalid: "s1" } }, secretParameters: [] } }))).toEqual([]);
  });
});
