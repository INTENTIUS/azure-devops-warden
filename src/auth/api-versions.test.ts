import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { API_AREAS, HOSTS } from "./api-versions.js";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const TABLE = fileURLToPath(new URL("./api-versions.ts", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|mts|js|mjs)$/.test(name) ? [p] : [];
  });
}

describe("API_AREAS", () => {
  it("gives each area a known host, a 7.1 GA or 7.1 preview version, and a paging mode", () => {
    for (const [key, row] of Object.entries(API_AREAS)) {
      expect(Object.keys(HOSTS), key).toContain(row.host);
      expect(row.version, key).toMatch(row.preview ? /^7\.1-preview\.\d+$/ : /^7\.1$/);
      expect(["continuation", "top-skip", "none"], key).toContain(row.paging);
      expect(row.reference, key).toMatch(/^https:\/\/learn\.microsoft\.com\//);
    }
  });

  it("is the only place in src/ that writes an api-version", () => {
    // A quoted version (major.minor, with or without a preview suffix), or api-version= followed by a digit.
    const version = /(["'`])\d+\.\d+(?:-preview(?:\.\d+)?)?\1|api-version=\d|-preview\.\d/;
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      if (file === TABLE) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (version.test(line)) offenders.push(`${relative(SRC, file)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
