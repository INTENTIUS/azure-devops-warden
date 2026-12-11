import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireConfigPath, resolveConfigPath } from "./resolve.js";
import { PolicyNotFoundError } from "./errors.js";

const dirWith = (...files: string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "adw-resolve-"));
  for (const f of files) writeFileSync(join(dir, f), "{}\n");
  return dir;
};

describe("resolveConfigPath", () => {
  it("an explicit path wins", () => {
    expect(resolveConfigPath("custom.yml", dirWith("governance.yml"))).toBe("custom.yml");
  });
  it("governance.yml is read when present, even beside governance.ts", () => {
    const dir = dirWith("governance.yml", "governance.ts");
    expect(resolveConfigPath(undefined, dir)).toBe(join(dir, "governance.yml"));
  });
  it("governance.ts is read when the .yml is absent", () => {
    const dir = dirWith("governance.ts");
    expect(resolveConfigPath(undefined, dir)).toBe(join(dir, "governance.ts"));
  });
  it("governance.json is not a default name", () => {
    expect(resolveConfigPath(undefined, dirWith("governance.json"))).toBeUndefined();
  });
});

describe("requireConfigPath", () => {
  it("with neither file throws the message the sibling wardens use, as exit 2", () => {
    const err = (() => {
      try {
        requireConfigPath(undefined, dirWith());
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(PolicyNotFoundError);
    expect((err as PolicyNotFoundError).exitCode).toBe(2);
    expect((err as Error).message).toBe("no --config given and no governance.yml or governance.ts in the working directory");
  });
});
