import { describe, it, expect } from "vitest";
import { runCli, usage } from "./run.js";
import { COMMAND_REGISTRY, type Command } from "./registry.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: { write: (t: string) => out.push(t) }, stderr: { write: (t: string) => err.push(t) } };
}

const fake: Command = { name: "ping", summary: "Reply with pong", run: async (argv) => (argv[0] === "fail" ? 3 : 0) };

describe("runCli", () => {
  it("prints help and exits 0 with no arguments, --help or -h", async () => {
    for (const argv of [[], ["--help"], ["-h"], ["ping", "--help"]]) {
      const io = capture();
      const code = await runCli(argv, { version: "1.2.3", commands: {}, ...io });
      expect(code).toBe(0);
      expect(io.out.join("")).toContain("Usage: azure-devops-warden");
      expect(io.err).toEqual([]);
    }
  });

  it("lists the registered commands in help", () => {
    const text = usage({ ping: fake });
    expect(text).toContain("ping  Reply with pong");
    expect(usage({})).toContain("(none)");
  });

  it("prints the version and exits 0", async () => {
    for (const flag of ["--version", "-v"]) {
      const io = capture();
      expect(await runCli([flag], { version: "1.2.3", commands: {}, ...io })).toBe(0);
      expect(io.out.join("")).toBe("1.2.3\n");
    }
  });

  it("exits 2 with a one-line message on an unknown command", async () => {
    const io = capture();
    const code = await runCli(["nope"], { version: "1.2.3", commands: { ping: fake }, ...io });
    expect(code).toBe(2);
    expect(io.out).toEqual([]);
    const msg = io.err.join("");
    expect(msg.trimEnd().split("\n")).toHaveLength(1);
    expect(msg).toContain("unknown command: nope");
  });

  it("does not treat inherited object keys as commands", async () => {
    const io = capture();
    expect(await runCli(["constructor"], { version: "1", commands: {}, ...io })).toBe(2);
  });

  it("runs a registered command with the remaining arguments and returns its exit code", async () => {
    const io = capture();
    expect(await runCli(["ping"], { version: "1", commands: { ping: fake }, ...io })).toBe(0);
    expect(await runCli(["ping", "fail"], { version: "1", commands: { ping: fake }, ...io })).toBe(3);
  });
});

describe("COMMAND_REGISTRY", () => {
  it("keys each command by its name", () => {
    for (const [key, cmd] of Object.entries(COMMAND_REGISTRY)) expect(cmd.name).toBe(key);
  });
});

describe("a command's own help", () => {
  it("<command> --help prints the command's help when it has one", async () => {
    const io = capture();
    const withHelp: Command = { ...fake, help: "Usage: ping\n" };
    expect(await runCli(["ping", "--help"], { version: "1", commands: { ping: withHelp }, ...io })).toBe(0);
    expect(io.out.join("")).toBe("Usage: ping\n");
  });

  it("passes the environment and the working directory to the command", async () => {
    const io = capture();
    let seen: unknown;
    const spy: Command = { name: "spy", summary: "", run: async (_argv, cio) => ((seen = [cio.env.X, cio.cwd]), 0) };
    await runCli(["spy"], { version: "1", commands: { spy }, ...io, env: { X: "y" }, cwd: "/w" });
    expect(seen).toEqual(["y", "/w"]);
  });
});
