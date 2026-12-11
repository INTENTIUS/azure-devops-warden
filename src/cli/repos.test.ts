import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeClient } from "../cycles/_testutil.js";
import { runCli } from "./run.js";
import { parseReposArgs, reposCommand, ReposArgError } from "./repos.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } };
}

const fake = () =>
  fakeClient({
    "GET _apis/projects": [{ name: "Platform" }],
    "GET Platform/_apis/git/repositories": [{ name: "api", remoteUrl: "https://dev.azure.com/acme/Platform/_git/api" }],
  });

async function run(argv: string[], env: Record<string, string> = { TOK: "secret-token" }, cwd = process.cwd()) {
  const io = capture();
  const code = await runCli(["repos", ...argv], { version: "1", commands: { repos: reposCommand({ client: fake }) }, ...io, env, cwd });
  return { code, out: io.out.join(""), err: io.err.join("") };
}

describe("parseReposArgs", () => {
  it("takes --project (comma separated) and --out, both optional", () => {
    expect(parseReposArgs([])).toEqual({});
    expect(parseReposArgs(["--project", "A, B", "--out=r.json"])).toEqual({ projects: ["A", "B"], out: "r.json" });
  });
  it("refuses unknown flags, stray words, repeats and empty values", () => {
    for (const argv of [["--cycles", "x"], ["x"], ["--out", "a", "--out", "b"], ["--out"], ["--project", ","]]) {
      expect(() => parseReposArgs(argv)).toThrow(ReposArgError);
    }
  });
});

describe("repos command", () => {
  it("prints the list to stdout and exits 0", async () => {
    const r = await run(["--org", "acme", "--token-env", "TOK"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ forge: "azure-devops", org: "acme", repos: [{ url: "https://dev.azure.com/acme/Platform/_git/api" }] });
  });

  it("writes --out, relative to the working directory, and says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adw-repos-cli-"));
    const r = await run(["--org", "acme", "--token-env", "TOK", "--out", "sub/repos.json"], { TOK: "t" }, dir);
    expect(r.code).toBe(0);
    expect(r.out).toBe("wrote sub/repos.json\n");
    expect(JSON.parse(readFileSync(join(dir, "sub/repos.json"), "utf8")).repos).toHaveLength(1);
  });

  it("exits 2 for an unknown project and writes nothing", async () => {
    const r = await run(["--org", "acme", "--token-env", "TOK", "--project", "Ghost"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("unknown project: Ghost");
  });

  it("exits 2 for bad flags and a missing token variable, and never prints the token", async () => {
    expect((await run(["--org", "acme", "--token-env", "TOK", "--mode", "apply"])).code).toBe(2);
    const noTok = await run(["--org", "acme", "--token-env", "NOPE"]);
    expect(noTok.code).toBe(2);
    const all = [(await run(["--org", "acme", "--token-env", "TOK", "--project", "Ghost"])).err, noTok.err].join("");
    expect(all).not.toContain("secret-token");
  });

  it("exits 3 when a request fails", async () => {
    const io = capture();
    const cmd = reposCommand({ client: () => fakeClient({}) });
    const code = await cmd.run(["--org", "acme", "--token-env", "TOK"], { stdout: io.stdout, stderr: io.stderr, env: { TOK: "t" }, cwd: "." });
    expect(code).toBe(3);
  });

  it("prints its own help", async () => {
    const r = await run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("--project <a,b>");
  });
});
