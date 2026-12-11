import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The fold and the run only differ for a file that is not data, and the fold
// refuses such a file before the comparison is reached. To exercise the
// comparison itself, the fold is replaced by one that answers differently
// from the file's real export.
vi.mock("@intentius/tsad-reference", () => ({
  EMPTY_HOST: {},
  foldProject: () => ({
    verdicts: new Map([["governance.ts", { kind: "fold", exports: new Map([["default", { orgs: { folded: {} } }]]) }]]),
  }),
}));

import { loadGovernanceConfig } from "./load.js";
import { PolicyModeMismatchError } from "./errors.js";

function policy(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "adw-mode-"));
  const path = join(dir, "governance.ts");
  writeFileSync(path, text);
  return path;
}

describe("--config-mode check", () => {
  it("fails with a PolicyModeMismatchError (exit 2) when the fold and the run disagree", async () => {
    const path = policy("export default { orgs: { ran: {} } };\n");
    const err = await loadGovernanceConfig(path, "check").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PolicyModeMismatchError);
    expect((err as PolicyModeMismatchError).exitCode).toBe(2);
    expect((err as Error).message).toContain("folding and running the policy disagree");
    expect((err as PolicyModeMismatchError).folded).toContain("folded");
    expect((err as PolicyModeMismatchError).ran).toContain("ran");
  });

  it("fold mode takes the folded value and run mode the real one", async () => {
    const path = policy("export default { orgs: { ran: {} } };\n");
    expect(Object.keys((await loadGovernanceConfig(path, "fold")).orgs ?? {})).toEqual(["folded"]);
    expect(Object.keys((await loadGovernanceConfig(path, "run")).orgs ?? {})).toEqual(["ran"]);
  });

  it("check passes when the two agree", async () => {
    const path = policy("export default { orgs: { folded: {} } };\n");
    await expect(loadGovernanceConfig(path, "check")).resolves.toEqual({ orgs: { folded: {} } });
  });
});
