import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { formatOrigin, formatOrigins, originAt, policyPath, seg, type FieldOrigin, type PolicyProvenance } from "./origin.js";
import { loadGovernancePolicy } from "../config/load.js";
import { resolveScopes } from "../config/scopes.js";

const at = (line: number, column: number) => ({ file: "governance.ts", line, column });

const PARAM: FieldOrigin = {
  kind: "composite-parameter",
  composite: "renamed",
  parameters: ["previously"],
  call: at(14, 18),
  arguments: { previously: at(14, 26) },
};
const DEFAULTED: FieldOrigin = { kind: "composite-parameter", composite: "preset", parameters: ["branch"], call: at(20, 5) };
const LITERAL: FieldOrigin = { kind: "composite-literal", composite: "renamed", call: at(14, 18), literal: at(8, 52) };
const DIRECT: FieldOrigin = { kind: "direct" };
const UNKNOWN: FieldOrigin = { kind: "unknown", reason: "host-call" };

const prov: PolicyProvenance = {
  paths: {
    "orgs.acme.projects.Platform.previously": DIRECT,
    "orgs.acme.projects.Platform.repos.api.previously": PARAM,
    "orgs.acme.projects.Platform.repos.api.defaultBranch": LITERAL,
    "orgs.acme.owned[0]": DIRECT,
    "orgs.acme.owned[1]": UNKNOWN,
    "orgs.acme.owned[2]": DIRECT,
    'orgs.acme.projects["My App"].pipelineSettings': DEFAULTED,
  },
};

describe("policy paths", () => {
  it("write a segment as .key, [\"key\"] or [n], the way the fold reports it", () => {
    expect(seg("acme")).toBe(".acme");
    expect(seg("my-org")).toBe('["my-org"]');
    expect(seg("My App")).toBe('["My App"]');
    expect(seg(2)).toBe("[2]");
    expect(policyPath("orgs", "acme", "projects", "My App", "branchPolicies", 0, "minimumApproverCount")).toBe(
      'orgs.acme.projects["My App"].branchPolicies[0].minimumApproverCount',
    );
  });
});

describe("originAt", () => {
  it("finds a scalar field exactly", () => {
    expect(originAt(prov, "orgs.acme.projects.Platform.repos.api.previously")).toEqual([PARAM]);
  });

  it("gives a list field the distinct origins of its elements", () => {
    expect(originAt(prov, "orgs.acme.owned")).toEqual([DIRECT, UNKNOWN]);
  });

  it("gives a path under a reported leaf that leaf's origin", () => {
    expect(originAt(prov, 'orgs.acme.projects["My App"].pipelineSettings.enforceJobAuthScope')).toEqual([DEFAULTED]);
  });

  it("is empty for a path the fold did not report", () => {
    expect(originAt(prov, "orgs.other.projects.P.previously")).toEqual([]);
    expect(originAt({ paths: {} }, "orgs")).toEqual([]);
  });
});

describe("formatOrigin", () => {
  it("prints each kind of origin with the file, line and column to edit", () => {
    expect(formatOrigin(DIRECT)).toBe("direct");
    expect(formatOrigin(PARAM)).toBe("renamed(...) argument previously at governance.ts:14:26");
    expect(formatOrigin(DEFAULTED)).toBe("preset(...) parameter branch (default applied), called at governance.ts:20:5");
    expect(formatOrigin(LITERAL)).toBe("renamed(...) sets it in its body at governance.ts:8:52, called at governance.ts:14:18");
    expect(formatOrigin(UNKNOWN)).toBe("unknown (host-call)");
  });

  it("joins several origins and names a field with none", () => {
    expect(formatOrigins([DIRECT, UNKNOWN])).toBe("direct; unknown (host-call)");
    expect(formatOrigins([])).toBe("unknown (not reported)");
  });
});

describe("origins of the example policy, from the scope a cycle runs in", () => {
  it("a field under a project scope's path resolves to the helper argument that set it", async () => {
    const { config, provenance } = await loadGovernancePolicy(resolve(import.meta.dirname, "..", "..", "examples", "governance.ts"), "fold");
    const platform = resolveScopes(config).find((s) => s.id === "project:acme/Platform")!;
    const path = `${platform.path}${seg("repos")}${seg("web")}${seg("previously")}`;
    expect(formatOrigins(originAt(provenance!, path))).toMatch(/^renamed\(\.\.\.\) argument previously at examples\/governance\.ts:\d+:\d+$/);
  });
});
